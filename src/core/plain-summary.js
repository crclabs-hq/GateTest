'use strict';
/**
 * The plain-English recap the CLI prints after a scan — what happened and the
 * ONE next command. Written for someone who has never used GateTest: no
 * jargon, no second wall of findings (the reporter already printed those).
 *
 * Lives in src/core rather than inline in bin/gatetest.js so the copy can be
 * asserted by tests without running a scan. The first-contact case is the one
 * that decides adoption (Fifty, move 23): a team turns the gate on against a
 * mature repo, the full scan blocks on years of backlog they did not write,
 * and the recap has to say "gatetest baseline --init" before anything else — or
 * they conclude the tool cries wolf and switch it off. A diff-scoped run or a
 * repo that already carries a baseline never gets that hint: there the
 * blocking findings ARE new code.
 */

const fs = require('fs');
const { baselinePath } = require('./baseline');
const { BASELINE_INIT, cliPrefix } = require('./cli-invocation');
const { budgetVerdictSentence, emptyScanVerdictLine, presentedGateStatus, licensedNotRunSentence } = require('./gate-status');
const { formatWarning: formatIgnoreWarning, formatNotJudged } = require('./ignore-file');
const { untrustedDisclosure, foreignMarkerNote } = require('./trust-context');
const { describeNotChecked } = require('./scan-limits');

const ANSI = { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', b: '\x1b[36m', bold: '\x1b[1m', dim: '\x1b[2m', off: '\x1b[0m' };
const PLAIN = { g: '', y: '', r: '', b: '', bold: '', dim: '', off: '' };

/**
 * Was this scan narrowed to changed files? True for --diff and for --pr /
 * --since (incremental), in which case a blocking finding is in code the
 * author just wrote and a baseline would hide exactly what the gate exists
 * to catch.
 */
function isDiffScoped(summary) {
  return summary.diffOnly === true || (summary.incremental !== null && summary.incremental !== undefined);
}

/**
 * Everything the recap needs beyond the summary: whether the repo already
 * carries a baseline (a file check, so bin stays thin and the lines function
 * stays pure), and the command prefix that works for this invocation
 * (`npx -p @gatetest/cli gatetest` under npx, where `gatetest` is not on PATH).
 */
function plainSummaryContext(summary, projectRoot, env = process.env) {
  let hasBaseline = false;
  try { hasBaseline = fs.existsSync(baselinePath(projectRoot)); } catch { hasBaseline = false; } // error-ok
  return { hasBaseline, diffScoped: isDiffScoped(summary), cli: cliPrefix(env) };
}

/**
 * "What now?" options as aligned rows: the command, then its reason. The
 * command column is as wide as the longest command, so the npx prefix
 * cannot push a reason out of line.
 */
function optionRows(options, c) {
  const width = Math.max(...options.map((o) => o.cmd.length));
  const rows = [];
  for (const o of options) {
    rows.push(`    ${c.b}${o.cmd}${c.off}${' '.repeat(width - o.cmd.length + 2)}${c.dim}— ${o.why}${c.off}`);
    if (o.more) rows.push(`    ${c.dim}${' '.repeat(width + 4)}${o.more}${c.off}`);
  }
  return rows;
}

/**
 * Build the recap as an array of lines. `ctx` is what plainSummaryContext
 * returns; `color: false` drops the ANSI codes (tests, and non-TTY output).
 */
function plainSummaryLines(summary, ctx = {}, { color = true } = {}) {
  const c = color ? ANSI : PLAIN;
  // One vocabulary (docs/onboarding-audit/05-synthesis.md §3): the recap names
  // the wizard the quickstart and /docs/baseline name, never the bare flag.
  const cli = ctx.cli || 'gatetest';
  const baselineCmd = `${cli} ${BASELINE_INIT}`;
  const checks = summary.checks || {};
  const blocking = checks.blockingErrors || 0;
  const soft = checks.softErrors || 0;
  const warnings = checks.warnings || 0;
  const baselined = checks.baselined || 0;
  const carried = (summary.carried && summary.carried.total) || checks.carried || baselined;
  const ignoreSuppressed = checks.ignoreSuppressed || 0;
  const lines = [];

  lines.push(`  ${c.dim}${'─'.repeat(52)}${c.off}`);

  // Baseline transparency — never let grandfathered findings look like a
  // clean bill of health.
  if (carried > 0) {
    lines.push(`  ${c.dim}Carried: ${carried} pre-existing finding(s) baselined — not blocking. Refresh: ${baselineCmd}${c.off}`);
  }

  // Ignore-suppression transparency (issue #657): a customer whose
  // `.gatetest.json` `ignore` key or `.gatetestignore` silenced findings
  // needs to see it actually took, combined across both sources (one
  // matcher, Doctrine #4 — see src/core/ignore-file.js).
  if (ignoreSuppressed > 0) {
    lines.push(`  ${c.dim}${ignoreSuppressed} findings suppressed by ignore (config + .gatetestignore)${c.off}`);
  }

  // A dead ignore line must not look like a live one: it suppresses nothing,
  // and the user who wrote it believes otherwise.
  for (const w of summary.ignoreWarnings || []) {
    lines.push(`  ${c.y}Warning: ${formatIgnoreWarning(w)}${c.off}`);
  }
  for (const w of summary.ignoreNotJudged || []) {
    lines.push(`  ${c.dim}Note: ${formatNotJudged(w)}${c.off}`);
  }
  // GT-F.93: an untrusted scan ignored the repository's own softening; say so.
  const notApplied = untrustedDisclosure(summary.trust) || foreignMarkerNote(summary.trust);
  if (notApplied) lines.push(`  ${c.y}Note: ${notApplied}${c.off}`);

  // Files the size ceiling kept out of the scan: a file that was not read must
  // not read as a file that was clean (Doctrine #6).
  if (summary.fileSizeLimit && summary.fileSizeLimit.warning) {
    lines.push(`  ${c.y}Warning: ${summary.fileSizeLimit.warning}${c.off}`);
  }
  // Header only: the per-file lines are in the report above (and the JSON).
  for (const l of describeNotChecked(summary, 0).slice(0, 1)) lines.push(`  ${c.y}${l}${c.off}`);

  // An empty scan is not a clean one. No source file under the root means
  // every module passed by default; say that INSTEAD of "You're good", and
  // say what actually decided the verdict.
  if (summary.nothingChecked && summary.nothingCheckedWhy) {
    // Not an empty tree: every module asked for could not run here (the
    // history checks with no history, src/core/git-history.js).
    lines.push(`  ${c.y}${c.bold}⚠ Nothing was checked:${c.off} ${summary.nothingCheckedWhy}.`);
    lines.push(summary.gateStatus === 'PASSED'
      ? `  ${c.dim}The gate passed by default, not by inspection. Pass --strict to make a run that checked nothing fail.${c.off}`
      : `  ${c.r}${c.bold}✗ Blocked under --strict:${c.off} a run that checked nothing enforces nothing.`, '');
    return lines;
  }
  if (summary.nothingChecked) {
    const where = summary.projectRoot || 'the project root';
    lines.push(`  ${c.y}${c.bold}⚠ Nothing was checked.${c.off} No source files found under ${where}.`);
    // The budget states keep their own sentence (how much never ran); then
    // the one empty-scan line, switched on each verdict explicitly
    // (src/core/gate-status.js) — never "blocked under --strict" unless it was.
    const budgetLine = budgetVerdictSentence(summary);
    if (budgetLine) lines.push(`  ${c.bold}${budgetLine}${c.off}`);
    lines.push(`  ${c.dim}${emptyScanVerdictLine(summary)}${c.off}`, '');
    return lines;
  }

  // Move 4 gap (2026-10-15): a budget cut is never "You're good" — the
  // modules that might have blocked never ran. Say how much was cut and the
  // way to get a real verdict. GT-F.86: this comes BEFORE report-only and reads
  // the verdict every surface presents (gate-status.js presentedGateStatus), so
  // a run that is both report-only and cut leads with the cut — "report only"
  // says nothing about how little was inspected.
  const presented = presentedGateStatus(summary);
  if (presented === 'PARTIAL' || presented === 'NOT_CHECKED') {
    lines.push(`  ${c.bold}${budgetVerdictSentence(summary)}${c.off}`);
    if (summary.gateStatus === 'REPORT_ONLY') {
      lines.push(`  ${c.dim}Also report only: the gate was not applied, so nothing here was enforced either.${c.off}`);
    }
    const next = Array.isArray(summary.licenseNotChecked) && summary.licenseNotChecked.length
      ? 'Next: set GATETEST_API_KEY (a GateTest key) and rerun to get a verdict.'
      : (summary.standingLedgerNotChecked
        ? 'Next: restore rule-standing.json (or fix/unset GATETEST_STANDING_LEDGER) and rerun to get a verdict.'
        : (summary.interrupted
          ? 'Next: rerun the same command and let it finish to get a verdict.'
          : 'Next: rerun the same command without --budget (or with a higher one) to get a verdict.'));
    lines.push(`  ${c.dim}${next}${c.off}`, '');
    return lines;
  }

  // REPORT_ONLY (#842 DR-a): the gate was not applied, so neither "you're
  // good" nor "blocking" is true. Count what was found and say so.
  if (summary.gateStatus === 'REPORT_ONLY') {
    const errors = (summary.checks && summary.checks.errors) || 0;
    lines.push(`  ${c.y}${c.bold}Report only — ${errors} error${errors === 1 ? '' : 's'} found, gate not applied.${c.off}`);
    lines.push(`  ${c.dim}Findings are listed above. Drop --report-only (or pass --strict) to enforce.${c.off}`, '');
    return lines;
  }

  if (summary.gateStatus === 'PASSED') {
    // `--diff` with no changed file: say so before the verdict. (nothingChecked stays false on
    // purpose: modules that walk the whole tree still ran, so "nothing ran" would be untrue.)
    if (summary.diffOnly === true && Array.isArray(summary.changedFiles) && summary.changedFiles.length === 0) {
      lines.push(`  ${c.y}${c.bold}0 files changed:${c.off} no changed file was scanned. Checks that read the whole tree still ran.`);
    }
    lines.push(`  ${c.g}${c.bold}✓ You're good.${c.off} Nothing${carried > 0 ? ' NEW' : ''} is blocking this commit.`);
    const licensedLine = licensedNotRunSentence(summary);
    if (licensedLine) lines.push(`  ${c.dim}${licensedLine}${c.off}`);
    if (soft || warnings) {
      lines.push(`  ${c.dim}${soft + warnings} low-priority note(s) noted — worth a look, but not blockers.${c.off}`);
    }
    lines.push(`  ${c.dim}Next: commit with confidence.${c.off}`, '');
    return lines;
  }

  // BLOCKED
  const issueWord = blocking === 1 ? 'issue is' : 'issues are';
  lines.push(`  ${c.r}${c.bold}✗ ${blocking} ${issueWord} blocking this commit.${c.off}`);
  if (soft) lines.push(`  ${c.dim}(+${soft} low-confidence finding(s) shown but NOT blocking.)${c.off}`);
  lines.push('');
  lines.push(`  ${c.bold}What now?${c.off} Pick one:`);

  // First contact with an existing codebase: a full scan, no baseline yet,
  // and it blocked. The backlog is not this commit's fault; say so first.
  const options = [];
  if (blocking > 0 && !ctx.diffScoped && !ctx.hasBaseline) {
    options.push({
      cmd: baselineCmd,
      why: `turning the gate on for an existing repo? Grandfather ${blocking === 1 ? 'it' : `these ${blocking}`} as today's debt;`,
      more: 'commit .gatetest/baseline.json and from then on only NEW findings block',
    });
  }
  options.push({ cmd: `${cli} fix --apply`, why: 'let AI fix them, then review the diff (needs ANTHROPIC_API_KEY)' });
  options.push({ cmd: `${cli} --noise`, why: 'if these look like false alarms, see which modules are noisy' });
  lines.push(...optionRows(options, c));
  lines.push(`    ${c.dim}add a line to ${c.off}${c.bold}.gatetestignore${c.off}${c.dim} — permanently silence a check you've judged safe${c.off}`);
  lines.push('');
  return lines;
}

module.exports = { plainSummaryLines, plainSummaryContext, isDiffScoped };
