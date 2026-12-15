'use strict';

/**
 * The composite Action's helper steps, as `gatetest <step>` subcommands.
 *
 * One definition (Doctrine §4) of "which code does each Action step run":
 * the private action.yml (run from a checkout of this repo) and the public
 * thin action (crclabs-hq/gatetest-action, which runs the published
 * @gatetest/cli through npx) both call `gatetest <step>`, and this table is
 * the only place that maps a step to its implementation.
 *
 * Why it exists (2026-10-16): the thin action runs only what the npm package
 * ships — bin/, src/, lib/ — and these helpers lived in scripts/, which it
 * did not ship. So on the thin action the grade, the PR summary comment,
 * auto-fix, inline suggestions and issue tracking all printed "not available
 * in this version". The scripts are now in package.json "files", and
 * tests/action-entry-points.test.js fails the suite when action.yml calls a
 * step that is not here, or a step's script is not in `npm pack`.
 *
 * Each script exports the function named by `export`; it takes
 * `(argv: string[])` and resolves to an exit code, or to `{ code }`.
 */

const path = require('path');
const { PACKAGE_ROOT } = require('./package-root');

const ROOT = PACKAGE_ROOT;

/** Static lazy loaders so esbuild bundles all Action steps into dist/gatetest.js. */
const ACTION_STEP_LOADERS = Object.freeze({
  grade: () => require('../../scripts/post-scan-summary-comment.js'),
  'comment-summary': () => require('../../scripts/post-scan-summary-comment.js'),
  'check-run': () => require('../reporters/check-run-reporter.js'),
  'ci-fix': () => require('../../scripts/ai-ci-fixer.js'),
  suggestions: () => require('../../scripts/post-suggestions-from-snapshot.js'),
  'track-non-fixable': () => require('../../scripts/track-non-fixable.js'),
});

/** @type {Readonly<Record<string, { script: string, export: string, summary: string }>>} */
const ACTION_STEPS = Object.freeze({
  grade: {
    script: 'scripts/post-scan-summary-comment.js',
    export: 'gradeMain',
    summary: 'Print "<grade> <score>" (A-F, 0-100) for the latest JSON report',
  },
  'comment-summary': {
    script: 'scripts/post-scan-summary-comment.js',
    export: 'main',
    summary: 'Post or update the one PR summary comment (pull_request events)',
  },
  'check-run': {
    script: 'src/reporters/check-run-reporter.js',
    export: 'main',
    summary: 'Post the findings as a check run with line annotations (needs checks: write)',
  },
  'ci-fix': {
    script: 'scripts/ai-ci-fixer.js',
    export: 'main',
    summary: 'AI auto-repair of a blocked gate (needs ANTHROPIC_API_KEY)',
  },
  suggestions: {
    script: 'scripts/post-suggestions-from-snapshot.js',
    export: 'main',
    summary: 'Post the auto-fix patches as inline suggestion comments on the PR',
  },
  'track-non-fixable': {
    script: 'scripts/track-non-fixable.js',
    export: 'main',
    summary: 'Open one issue per error finding auto-fix did not resolve',
  },
});

function isActionStep(name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(ACTION_STEPS, name);
}

/**
 * Run step `name` with `argv`; resolves to its exit code. The helpers are
 * informational by contract — each resolves 0 even when it could not post —
 * so a non-zero code here is a crash, which action.yml turns into a warning.
 * @param {string} name
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
async function runActionStep(name, argv = []) {
  if (!isActionStep(name)) throw new Error(`unknown action step "${name}"`);
  const step = ACTION_STEPS[name];
  const loader = ACTION_STEP_LOADERS[name];
  const mod = typeof loader === 'function' ? loader() : require(path.join(ROOT, step.script));
  const fn = mod[step.export];
  if (typeof fn !== 'function') throw new Error(`${step.script} does not export ${step.export}()`);
  const result = await fn(argv);
  if (typeof result === 'number') return result;
  return result && typeof result.code === 'number' ? result.code : 0;
}

module.exports = { ACTION_STEPS, isActionStep, runActionStep };
