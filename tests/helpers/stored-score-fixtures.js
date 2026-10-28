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
// A module that threw or timed out: cli-engine-runner.js stamps `crashed` with the
// reason string and leaves the envelope otherwise looking like a skip (GT-F.94).
const CRASH = (name, crashed = 'boom from the module') => ({ name, status: 'skipped', checks: 0, issues: 0, duration: 0, crashed });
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
  // Withheld: a module crashed (GT-F.94), whatever score was stored
  { name: 'GT-F.94: a completed scored row with one crashed module', row: { status: 'completed', score: 100, results: [RAN('a'), RAN('b'), CRASH('c')] }, readable: false },
  { name: 'GT-F.94: every module crashed (stored 100)', row: { status: 'completed', score: 100, results: [CRASH('a'), CRASH('b')] }, readable: false },
  { name: 'GT-F.94: a crashed module beside a budget-cut one', row: { status: 'completed', score: 90, results: [RAN('a'), CRASH('b'), CUT('c')] }, readable: false },
  { name: 'GT-F.94: crashed stamp is the first element, the rest ran', row: { status: 'completed', score: 80, results: [CRASH('a'), RAN('b')] }, readable: false },
  { name: 'GT-F.94: crashed stamp among non-object elements', row: { status: 'completed', score: 75, results: [null, 'x', 7, CRASH('b')] }, readable: false },
  { name: 'GT-F.94: crashed is boolean true', row: { status: 'completed', score: 95, results: [RAN('a'), CRASH('b', true)] }, readable: false },
  { name: 'GT-F.94: crashed is the number 1', row: { status: 'completed', score: 95, results: [RAN('a'), CRASH('b', 1)] }, readable: false },
  { name: 'GT-F.94: crashed is a negative number', row: { status: 'completed', score: 95, results: [RAN('a'), CRASH('b', -2.5)] }, readable: false },
  { name: 'GT-F.94: crashed is a one-character string', row: { status: 'completed', score: 95, results: [RAN('a'), CRASH('b', 'x')] }, readable: false },
  { name: 'GT-F.94: crashed is the string "false" (a non-empty string is truthy)', row: { status: 'completed', score: 95, results: [RAN('a'), CRASH('b', 'false')] }, readable: false },
  { name: 'GT-F.94: crashed is the string "0" (a non-empty string is truthy)', row: { status: 'completed', score: 95, results: [RAN('a'), CRASH('b', '0')] }, readable: false },
  { name: 'GT-F.94: crashed is an empty object (truthy in JS)', row: { status: 'completed', score: 95, results: [RAN('a'), CRASH('b', {})] }, readable: false },
  { name: 'GT-F.94: crashed is an empty array (truthy in JS)', row: { status: 'completed', score: 95, results: [RAN('a'), CRASH('b', [])] }, readable: false },
  { name: 'GT-F.94: crashed is an object with a reason', row: { status: 'completed', score: 95, results: [RAN('a'), CRASH('b', { reason: 'timeout' })] }, readable: false },
  // Kept (the control of each pair above)
  { name: 'control: full scan, every module ran', row: { status: 'completed', score: 85, results: [RAN('a'), RAN('b')] }, readable: true },
  { name: 'control: a module skipped because it does not apply is not a cut', row: { status: 'completed', score: 100, results: [RAN('a'), N_A('wp')] }, readable: true },
  { name: 'control: results missing (cannot be told from a full scan)', row: { status: 'completed', score: 70, results: null }, readable: true },
  { name: 'control: results not an array (a JSON string)', row: { status: 'completed', score: 70, results: 'oops' }, readable: true },
  { name: 'control: results an object, not an array', row: { status: 'completed', score: 70, results: { skipped: BUDGET_SKIP_REASON } }, readable: true },
  { name: 'control: non-object elements, no cut mark', row: { status: 'completed', score: 60, results: [null, 'x', 7] }, readable: true },
  { name: 'control: a score of 0 is a score (not "no score")', row: { status: 'completed', score: 0, results: [RAN()] }, readable: true },
  { name: 'control: GT-F.94 crashed:false is a module that completed', row: { status: 'completed', score: 90, results: [RAN('a'), CRASH('b', false)] }, readable: true },
  { name: 'control: GT-F.94 crashed:null is a module that completed', row: { status: 'completed', score: 90, results: [RAN('a'), CRASH('b', null)] }, readable: true },
  { name: 'control: GT-F.94 crashed:0 is a module that completed', row: { status: 'completed', score: 90, results: [RAN('a'), CRASH('b', 0)] }, readable: true },
  { name: 'control: GT-F.94 crashed:"" is a module that completed', row: { status: 'completed', score: 90, results: [RAN('a'), CRASH('b', '')] }, readable: true },
  { name: 'control: GT-F.94 a skip that names no crash is not a crash', row: { status: 'completed', score: 90, results: [RAN('a'), { name: 'b', status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: 'did not complete: boom' }] }, readable: true },
  { name: 'control: GT-F.94 "crashed" only as a value or on a non-stamp key is not a stamp', row: { status: 'completed', score: 90, results: [RAN('a'), { name: 'crashed', status: 'passed', checks: 1, issues: 0, duration: 1, details: ['crashed'] }, { name: 'c', crashedAt: 'x' }] }, readable: true },
  { name: 'control: GT-F.94 a crash stamp on a results object (not an array) cannot be told from a full scan', row: { status: 'completed', score: 70, results: { crashed: 'boom' } }, readable: true },
  { name: 'control: GT-F.94 a crashed module on a failed row is never "cut"', row: { status: 'failed', score: 40, results: [CRASH('a')] }, readable: true },
  { name: 'control: a failed row with a score is never "cut"', row: { status: 'failed', score: 40, results: [CUT('a')] }, readable: true },
  { name: 'control: a pending row has no score because it has no result', row: { status: 'pending', score: null, results: null }, readable: false },
  { name: 'control: a row with no status is not "cut" either', row: { status: null, score: 55, results: [] }, readable: true },
];

module.exports = { FIXTURES, RAN, CUT, CRASH, N_A };
