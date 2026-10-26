'use strict';

/**
 * AI CI-fixer proof — what the fixer's PR may honestly claim.
 *
 * MOVE 8 audit (2026-10-15): the CI-fixer opened a PR once its local gate
 * went green, with a body that carried the CI log and the diagnosis but no
 * output from the command it re-ran, and it never asked the fake-fix
 * detector about its own patches — so a patch that made the gate green by
 * skipping the failing test, or by emptying the catch that threw, shipped
 * as a "repair".
 *
 * This file is the fixer's half of the one fix-proof definition
 * (src/core/fix-proof.js): judge every patch, and render the before/after
 * of the re-run command through the same composer sections the hosted fix
 * PR uses (./pr-composer — synced from website/app/lib by
 * scripts/sync-lib.js). Kept out of ai-ci-fixer-core.js, which is already
 * past the PR-size budget.
 */

const { judgeFixes, tailOutput, scrubLocalPaths } = require('../src/core/fix-proof');
const { renderFixProof, renderTestRun } = require('./pr-composer');

const { GATE_ARGS } = require('./ai-ci-fixer-core');

/** The command `runGate` executes, as the PR body prints it. */
const GATE_COMMAND = `node ${GATE_ARGS.join(' ')}`;

/**
 * Judge a patch set against the contents it replaces.
 *
 * @param {Array<{ file: string, content: string }>} patches
 * @param {Record<string, string>} originalContents  file → content before the patch
 * @returns {{ withheld: Array<{ file: string, reason: string }>, proof: { lineCap: null, verdicts: object[] } }}
 */
function judgePatches(patches, originalContents) {
  const fixes = (patches || []).map((p) => ({
    file: p.file,
    original: Object.prototype.hasOwnProperty.call(originalContents || {}, p.file) ? originalContents[p.file] : '',
    fixed: p.content,
  }));
  const { withheld, proof } = judgeFixes(fixes);
  return { withheld: withheld.map((w) => ({ file: w.fix.file, reason: w.verdict.reason })), proof };
}

/**
 * How the PR body names the re-run in report mode: the engine's own command,
 * at the suite the Action ran, on the files the report named. Display only —
 * no local path (the executed command holds the engine's absolute path).
 */
function reportGate(suite, files) {
  const s = suite || 'quick';
  return {
    label: `GateTest ${s} suite (engine re-run on the patched files)`,
    command: ['gatetest', '--suite', s, ...(files || []).flatMap((f) => ['--file', f])].join(' '),
  };
}

/** A runGate result as a composer run side: passed + output tail, local paths scrubbed. */
function gateSide(result, repoRoot) {
  if (!result) return null;
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
  return { passed: Boolean(result.ok), output: scrubLocalPaths(tailOutput(output), repoRoot) };
}

/**
 * The proof sections for the CI-fixer PR body.
 *
 * @param {{ fixProof?: object, gateBefore?: object|null, gateAfter?: object|null, repoRoot?: string }} opts
 *   `gateBefore` / `gateAfter` — `runGate` results on the code before the
 *   patch and after it. A `gateAfter` alone renders "before: not run".
 *   `gate` — `{ label, command }` naming the re-run when it is not the
 *   default quick-suite command (report mode: `reportGate`).
 * @returns {string}  markdown ('' never — both sections always say something)
 */
function renderProofSections({ fixProof, gateBefore, gateAfter, repoRoot, gate } = {}) {
  const testRun = gateAfter
    ? {
        state: 'ran',
        runs: [{
          label: gate ? gate.label : 'GateTest quick suite (local re-run)',
          command: gate ? gate.command : GATE_COMMAND,
          before: gateSide(gateBefore, repoRoot),
          after: gateSide(gateAfter, repoRoot),
        }],
      }
    : { state: 'not-run', reason: 'the fixer did not re-run a command after applying this patch' };
  const parts = [renderFixProof(fixProof), renderTestRun(testRun)];
  if (gateBefore && gateBefore.ok) {
    parts.push('The re-run command passed before the patch too, so it does not reproduce the CI failure: this re-run shows the patch breaks nothing it checks, not that it fixes the failing workflow. Confirm with the workflow itself.');
  }
  return parts.join('\n\n');
}

module.exports = { GATE_COMMAND, judgePatches, renderProofSections, reportGate };
