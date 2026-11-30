'use strict';
/**
 * NOT CHECKED, shared by every trainer (docs/DOCTRINE.md principle 1: three
 * states, never two). A trainer whose input was missing, empty, errored or
 * polluted records why in `report.notChecked` as { input, reason }, and its
 * markdown leads with a NOT CHECKED block instead of a clean-sounding
 * "nothing found" line.
 *
 * Why (measured on main, 2026-10-25): the adversarial-mutator published
 * "Mutations tried: 0 ... No coverage holes detected." over an aborted run,
 * and the pattern-miner published test fixtures as its top rule keys. The
 * nightly workflow collects every report's `notChecked` into
 * .gatetest-train/not-checked.txt (scripts/ops/trainer-not-checked.js), which
 * lists them in the PR body and turns the run red.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Markdown lines for a report's NOT CHECKED block ([] when there is none). */
function notCheckedLines(notChecked) {
  const list = Array.isArray(notChecked) ? notChecked : [];
  if (list.length === 0) return [];
  const lines = ['## NOT CHECKED', '', 'This report is not a clean result. What was not checked, and why:', ''];
  for (const n of list) lines.push(`- **${n.input || 'input'}**: ${n.reason}`);
  lines.push('');
  return lines;
}

/** The entries of an upstream report's notChecked that concern `inputs`. */
function carryForward(upstream, inputs) {
  const list = upstream && Array.isArray(upstream.notChecked) ? upstream.notChecked : [];
  const want = new Set(inputs);
  return list.filter((n) => want.has(n.input));
}

/** One-shot warning logger scoped to a trainer name. */
function createWarnOnce(tag) {
  let warned = false;
  return function warnOnce(msg) {
    if (warned) return;
    warned = true;
    // eslint-disable-next-line no-console
    console.warn(`[${tag}] ${msg}`);
  };
}

/** Shared CLI entrypoint for nightly trainers: prints markdown and caches latest JSON. */
function runTrainerCli({ run, renderMarkdown, latestFilename, warnOnce }) {
  Promise.resolve()
    .then(() => run())
    .then((report) => {
      process.stdout.write(`${renderMarkdown(report)}\n`);
      const outDir = path.join(os.homedir(), '.gatetest', 'trainers');
      try {
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, latestFilename), JSON.stringify(report, null, 2));
      } catch { /* error-ok — the latest-report file is a convenience copy; the report is already returned */ }
    })
    .catch((err) => {
      warnOnce(`fatal: ${err && err.message}`);
      process.exit(0);
    });
}

module.exports = { notCheckedLines, carryForward, createWarnOnce, runTrainerCli };
