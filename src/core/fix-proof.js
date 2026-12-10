'use strict';

/**
 * Fix proof — what a fix PR may honestly say about each change it ships.
 *
 * The MOVE 8 audit (2026-10-15) found three gaps on every fix path GateTest
 * opens a PR from (hosted /api/scan/fix, `gatetest --auto-pr`, the AI
 * CI-fixer, MCP compose_pr):
 *   1. the PR body claimed each generated regression test "demonstrates the
 *      original bug would have failed" (website/app/lib/pr-composer.js:158,
 *      :348) — the tests were never run;
 *   2. the fake-fix detector — the module that catches a skipped test, a
 *      swallowed error, a stubbed return — never read a single fix diff
 *      (no reference in the fix route, the composer, try-fix, the attempt
 *      loop or the CI-fixer);
 *   3. nothing capped how many lines a fix rewrote (fix-cap.js caps files).
 *
 * This module is the one definition every fix path imports for (2) and (3):
 * a per-file verdict — clean / flagged / withheld / not checked — computed
 * from the same pattern rules that gate a customer's own PR, plus the line
 * counts from the one line diff (`./line-diff`). A blocking verdict
 * (an error-severity symptom patch, or a change over the line cap) means the
 * change is WITHHELD: callers drop it before the commit, never ship it with a
 * note. "Not checked" is printed, never folded into clean (Doctrine §1, §6).
 *
 * Pure: no file or network I/O, no AI, no git (scrubLocalPaths reads the
 * home directory's name, nothing more).
 */

const os = require('os');
const { unifiedDiff, diffStats } = require('./line-diff');
const { diagnosticText } = require('./diagnostic');
const { judgeDiffPatterns, isDetectorSourceFile, describePatternRules } = require('../modules/fake-fix-detector');

/** The four verdicts a fix diff can carry. */
const VERDICT = Object.freeze({
  CLEAN: 'clean',
  FLAGGED: 'flagged',
  WITHHELD: 'withheld',
  NOT_CHECKED: 'not-checked',
});

/**
 * Why a hosted run cannot show a test result. The hosted fix engine runs
 * inside a web request on the Tallrig box: it does not check out, install or
 * execute the customer's project, so no test it writes or finds is run
 * (CLAUDE.md PRICING honesty note — same reason mutation and chaos ship via
 * the Action). One sentence, imported by the route, so the PR body and any
 * other surface say the same thing.
 */
const HOSTED_TESTS_NOT_RUN =
  'the hosted fix engine runs inside a web request and does not execute your project, so no test was run against these changes';

/** Normalise a path to the `/`-joined form a diff header carries. */
function toDiffPath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * The detector's findings in the shape a PR body renders: rule, severity,
 * title, line. Snippets stay out of the PR body — the diff is already there.
 */
function slimFindings(findings) {
  return findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, title: f.title, line: f.line }));
}

/**
 * Judge one change.
 *
 * @param {{ file: string, original?: string, fixed?: string }} fix
 * @param {{ lineCap?: number | null }} [opts]
 *   `lineCap` — the most lines (added + removed) a change to one EXISTING
 *   file may carry in this run; null/undefined = no cap applied.
 * @returns {{
 *   file: string, state: string, added: number | null, removed: number | null,
 *   linesChanged: number | null, overCap: boolean,
 *   findings: Array<{ ruleId: string, severity: string, title: string, line: number }>,
 *   reason: string | null,
 * }}
 */
function judgeFix(fix, opts = {}) {
  const file = toDiffPath(fix && fix.file);
  const lineCap = Number.isFinite(opts.lineCap) && opts.lineCap > 0 ? opts.lineCap : null;
  const base = { file, added: null, removed: null, linesChanged: null, overCap: false, findings: [], reason: null };

  if (!fix || typeof fix.original !== 'string' || typeof fix.fixed !== 'string') {
    return { ...base, state: VERDICT.NOT_CHECKED, reason: 'the before/after content of this change was not available to the check' };
  }

  const stats = diffStats(fix.original, fix.fixed);

  // Too large to align exactly: the block counts are display, not a
  // measurement, and the block diff would hand the detector every unchanged
  // line as "added". Decide only on the proven lower bound; never print a
  // made-up count (review of PR #6521, 2026-10-16).
  if (!stats.exact) {
    if (lineCap !== null && fix.original !== '' && stats.changedAtLeast > lineCap) {
      return {
        ...base,
        overCap: true,
        state: VERDICT.WITHHELD,
        reason: `changes more than ${stats.changedAtLeast} lines; the cap for one file in this run is ${lineCap}`,
      };
    }
    return {
      ...base,
      state: VERDICT.NOT_CHECKED,
      reason: `the change is too large to diff exactly (more than ${stats.changedAtLeast} lines changed), so neither the line count nor the symptom-patch detector could judge it`,
    };
  }

  const counted = { ...base, added: stats.added, removed: stats.removed, linesChanged: stats.changed };

  // The cap bounds how much of an EXISTING file a fix rewrites. A file the
  // fix creates (a missing config, a generated test) is all additions by
  // definition and is judged on content, not size.
  if (lineCap !== null && fix.original !== '' && stats.changed > lineCap) {
    return {
      ...counted,
      overCap: true,
      state: VERDICT.WITHHELD,
      reason: `changes ${stats.changed} lines; the cap for one file in this run is ${lineCap}`,
    };
  }
  if (!isDetectorSourceFile(file)) {
    return { ...counted, state: VERDICT.NOT_CHECKED, reason: 'the symptom-patch detector reads source files only' };
  }

  let findings;
  try {
    findings = judgeDiffPatterns(unifiedDiff(file, fix.original, fix.fixed));
  } catch (err) {
    return { ...counted, state: VERDICT.NOT_CHECKED, reason: 'the symptom-patch detector failed', diagnostic: diagnosticText(err) };
  }

  const slim = slimFindings(findings);
  const blocking = slim.filter((f) => f.severity === 'error');
  if (blocking.length > 0) {
    const titles = [...new Set(blocking.map((f) => f.title))].join('; ');
    return { ...counted, findings: slim, state: VERDICT.WITHHELD, reason: `symptom patch: ${titles}` };
  }
  if (slim.length > 0) return { ...counted, findings: slim, state: VERDICT.FLAGGED };
  return { ...counted, state: VERDICT.CLEAN };
}

/**
 * Judge every change a PR is about to carry.
 *
 * @template {{ file: string, original?: string, fixed?: string }} F
 * @param {F[]} fixes
 * @param {{ lineCap?: number | null }} [opts]
 * @returns {{
 *   shipped: F[],
 *   withheld: Array<{ fix: F, verdict: ReturnType<typeof judgeFix> }>,
 *   proof: { lineCap: number | null, verdicts: Array<ReturnType<typeof judgeFix>>, rules: { withholds: string[], notes: string[] } },
 * }}
 *   `proof` is plain data — exactly what `composePrBody({ fixProof })` renders.
 *   `rules` is the detector's own list of the shapes that withhold a change
 *   and the shapes that only note one, so the PR body names what was
 *   actually checked instead of typing a list that drifts from the rules.
 */
function judgeFixes(fixes, opts = {}) {
  const lineCap = Number.isFinite(opts.lineCap) && opts.lineCap > 0 ? opts.lineCap : null;
  const shipped = [];
  const withheld = [];
  const verdicts = [];
  for (const fix of Array.isArray(fixes) ? fixes : []) {
    const verdict = judgeFix(fix, { lineCap });
    verdicts.push(verdict);
    if (verdict.state === VERDICT.WITHHELD) withheld.push({ fix, verdict });
    else shipped.push(fix);
  }
  return { shipped, withheld, proof: { lineCap, verdicts, rules: describePatternRules() } };
}

/**
 * The last lines of a command's output, bounded for a PR body. Keeps the
 * tail because that is where a test runner prints its summary.
 *
 * @param {string} text
 * @param {{ maxLines?: number, maxChars?: number }} [opts]
 * @returns {string}
 */
function tailOutput(text, opts = {}) {
  const maxLines = opts.maxLines || 40;
  const maxChars = opts.maxChars || 4000;
  const lines = String(text ?? '').replace(/\s+$/, '').split(/\r?\n/);
  let out = lines.slice(-maxLines).join('\n');
  if (out.length > maxChars) out = out.slice(-maxChars);
  return out;
}

/**
 * Command output goes into a PR body, often on a public repository: replace
 * the machine-local project root and the home directory (both separator
 * forms, and the drive-less form Node prints for a cwd-relative test
 * location like `..\..\Users\<name>\…`) so a stack trace does not
 * publish a developer's local paths.
 *
 * @param {string} output
 * @param {string} [projectRoot]
 * @returns {string}
 */
function scrubLocalPaths(output, projectRoot) {
  let out = String(output ?? '');
  for (const [root, label] of [[projectRoot, '<repo>'], [os.homedir(), '~']]) {
    if (!root) continue;
    const bare = root.replace(/^[A-Za-z]:/, '');
    const forms = [root, bare].flatMap((r) => [r, r.split('\\').join('/'), r.split('/').join('\\')]);
    for (const form of new Set(forms.filter((f) => f.length > 3))) {
      out = out.split(form).join(label);
    }
  }
  return out;
}

// Isolated sandbox proof gate (GT-F.130): loaded lazily with turbopackIgnore
// so website/app/lib/fix-proof.js keeps this module pure for Next.js bundling.
function _loadGate() {
  return require(/* turbopackIgnore: true */ './fix-proof-gate');
}

function proveFix(options) {
  return _loadGate().proveFix(options);
}

function proveFixInMicroVm(options) {
  return _loadGate().proveFixInMicroVm(options);
}

function formatFixProofMarkdown(proof) {
  return _loadGate().formatFixProofMarkdown(proof);
}

function gateFixProposal(proposal, proof) {
  return _loadGate().gateFixProposal(proposal, proof);
}

module.exports = {
  VERDICT,
  HOSTED_TESTS_NOT_RUN,
  judgeFix,
  judgeFixes,
  tailOutput,
  scrubLocalPaths,
  toDiffPath,
  proveFix,
  proveFixInMicroVm,
  formatFixProofMarkdown,
  gateFixProposal,
};
