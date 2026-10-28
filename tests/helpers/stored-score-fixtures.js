'use strict';

/**
 * One fixture list for the stored-score rule (GT-F.90), shared by the fast
 * test (the JS rule, `storedScoreForRead`) and the heavy test (the SQL twin,
 * `storedScoreReadableSql`, on a real PostgreSQL): the two cannot be checked
 * against different rows. `readable` is the expected answer, written by hand,
 * so a rule that withheld everything (or nothing) fails on the other half of
 * each pair.
 *
 * A row is as the `scans` table stores it: status, score, results.
 */

const { BUDGET_SKIP_REASON } = require('../../src/core/gate-status.js');

const RAN = (name = 'syntax') => ({ name, status: 'passed', checks: 4, issues: 0, duration: 5 });
const CUT = (name) => ({ name, status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: BUDGET_SKIP_REASON });
const N_A = (name) => ({ name, status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: 'no live site to probe' });

/** @type {Array<{name: string, row: {status: string|null, score: number|null, results: unknown}, readable: boolean}>} */
const FIXTURES = [
  // Withheld
  { name: 'legacy row, every module budget-cut (stored 100)', row: { status: 'completed', score: 100, results: [CUT('a'), CUT('b')] }, readable: false },
  { name: 'legacy row, some modules ran and one was budget-cut', row: { status: 'completed', score: 95, results: [RAN('a'), CUT('b')] }, readable: false },
  { name: 'legacy row, zero modules (an empty scan stored 100)', row: { status: 'completed', score: 100, results: [] }, readable: false },
  { name: 'GT-F.15 row, score never stored', row: { status: 'completed', score: null, results: [RAN()] }, readable: false },
  { name: 'completed row with neither score nor results', row: { status: 'completed', score: null, results: null }, readable: false },
  { name: 'cut mark among non-object elements', row: { status: 'completed', score: 90, results: [null, 'x', 7, CUT('b')] }, readable: false },
  // Kept (the control of each pair above)
  { name: 'control: full scan, every module ran', row: { status: 'completed', score: 85, results: [RAN('a'), RAN('b')] }, readable: true },
  { name: 'control: a module skipped because it does not apply is not a cut', row: { status: 'completed', score: 100, results: [RAN('a'), N_A('wp')] }, readable: true },
  { name: 'control: results missing (cannot be told from a full scan)', row: { status: 'completed', score: 70, results: null }, readable: true },
  { name: 'control: results not an array (a JSON string)', row: { status: 'completed', score: 70, results: 'oops' }, readable: true },
  { name: 'control: results an object, not an array', row: { status: 'completed', score: 70, results: { skipped: BUDGET_SKIP_REASON } }, readable: true },
  { name: 'control: non-object elements, no cut mark', row: { status: 'completed', score: 60, results: [null, 'x', 7] }, readable: true },
  { name: 'control: a score of 0 is a score (not "no score")', row: { status: 'completed', score: 0, results: [RAN()] }, readable: true },
  { name: 'control: a failed row with a score is never "cut"', row: { status: 'failed', score: 40, results: [CUT('a')] }, readable: true },
  { name: 'control: a pending row has no score because it has no result', row: { status: 'pending', score: null, results: null }, readable: false },
  { name: 'control: a row with no status is not "cut" either', row: { status: null, score: 55, results: [] }, readable: true },
];

module.exports = { FIXTURES, RAN, CUT, N_A };
