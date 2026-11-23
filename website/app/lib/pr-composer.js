/**
 * PR-body composer.
 *
 * Phase 1.4 of THE FIX-FIRST BUILD PLAN. Builds the markdown PR body
 * that ships with every auto-fix PR — assembles the artifacts from the
 * iterative loop (1.1), syntax gate (1.2a), scanner gate (1.2b), and
 * test generator (1.3) into one structured report.
 *
 * The PR body is the customer's primary interface to what GateTest
 * did. Every other competitor either (a) gives one-liner commits with
 * no rationale or (b) buries findings in a SaaS dashboard. We put the
 * full audit trail directly on their PR — issues fixed, attempts per
 * fix, gate results, regression tests written, before/after scan
 * comparison.
 *
 * Pure string composition, zero dependencies, fully testable.
 *
 * Inputs: every artifact the orchestrator already collects (no new
 * data needed).
 *
 * Output: a single markdown string ready to hand to openPullRequest.
 */

const { SITE_URL } = require('./site-url');
const { withRef } = require('./attribution');
const { customerFixError } = require('./not-checked-copy');

/**
 * Render the per-file fix history table.
 * Each row: file, issues count, attempt count, attempt outcome breakdown,
 * total Claude time spent.
 */
function renderAttemptHistoryTable(attemptHistoryByFile) {
  if (!attemptHistoryByFile || Object.keys(attemptHistoryByFile).length === 0) {
    return '';
  }
  const rows = Object.entries(attemptHistoryByFile)
    .filter(([, info]) => info && Array.isArray(info.attempts))
    .map(([file, info]) => {
      const total = info.attempts.length;
      const lastOutcome = total > 0 ? info.attempts[total - 1].outcome : '—';
      const totalMs = info.attempts.reduce((sum, a) => sum + (a.durationMs || 0), 0);
      const breakdown = info.attempts.reduce((acc, a) => {
        acc[a.outcome] = (acc[a.outcome] || 0) + 1;
        return acc;
      }, {});
      const breakdownText = Object.entries(breakdown)
        .map(([k, v]) => `${v}× ${k}`)
        .join(', ');
      const status = info.success ? '✅' : '❌';
      return `| ${status} \`${file}\` | ${total} | ${breakdownText} | ${totalMs}ms | ${lastOutcome} |`;
    });
  if (rows.length === 0) return '';
  return [
    '### Per-file fix history',
    '',
    '| File | Attempts | Outcomes | AI time | Final |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}

/**
 * Render the gate-results section. Each gate gets one line.
 */
function renderGateResults({ syntaxGate, scannerGate, testGen }) {
  const lines = ['### Gate results', ''];
  if (syntaxGate && syntaxGate.summary) {
    lines.push(`- **Syntax gate** — ${syntaxGate.summary}`);
  }
  if (scannerGate && scannerGate.summary) {
    lines.push(`- **Cross-file scanner gate** — ${scannerGate.summary}`);
  } else if (scannerGate && scannerGate.skipped) {
    lines.push(`- **Cross-file scanner gate** — skipped (${scannerGate.reason || 'caller did not pass scan baseline'})`);
  }
  if (testGen && testGen.summary) {
    lines.push(`- **Test generation** — ${testGen.summary}`);
  }
  if (lines.length === 2) return ''; // header only — nothing useful
  return lines.join('\n');
}

/**
 * Render the before/after scan comparison table.
 * Each row: module, before-count, after-count, delta.
 * Only rendered when both originalFindings and postFixFindings are
 * provided — otherwise the comparison is meaningless.
 */
function renderBeforeAfterScan({ originalFindingsByModule, postFixFindingsByModule }) {
  const hasOriginal = originalFindingsByModule && Object.keys(originalFindingsByModule).length > 0;
  const hasPost = postFixFindingsByModule && Object.keys(postFixFindingsByModule).length > 0;
  if (!hasOriginal && !hasPost) return '';

  const moduleNames = new Set([
    ...Object.keys(originalFindingsByModule || {}),
    ...Object.keys(postFixFindingsByModule || {}),
  ]);

  const rows = [];
  let totalBefore = 0;
  let totalAfter = 0;
  for (const name of [...moduleNames].sort()) {
    const before = (originalFindingsByModule?.[name] || []).length;
    const after = (postFixFindingsByModule?.[name] || []).length;
    totalBefore += before;
    totalAfter += after;
    if (before === 0 && after === 0) continue; // skip clean-throughout modules
    const delta = after - before;
    const arrow = delta < 0 ? `-${Math.abs(delta)} ✅` : delta > 0 ? `+${delta} ⚠️` : '0';
    rows.push(`| \`${name}\` | ${before} | ${after} | ${arrow} |`);
  }

  if (rows.length === 0) return '';

  const totalDelta = totalAfter - totalBefore;
  const totalArrow = totalDelta < 0 ? `-${Math.abs(totalDelta)} ✅` : totalDelta > 0 ? `+${totalDelta} ⚠️` : '0';

  return [
    '### Before vs after',
    '',
    '| Module | Before | After | Delta |',
    '| --- | --- | --- | --- |',
    ...rows,
    `| **TOTAL** | **${totalBefore}** | **${totalAfter}** | **${totalArrow}** |`,
  ].join('\n');
}

/**
 * Render the fixed-files section (the human-readable list).
 */
function renderFixedFiles(fixes) {
  if (!Array.isArray(fixes) || fixes.length === 0) return '';
  // Skip auto-generated regression tests in this section — they get
  // their own section since they're net-additive code, not fixes.
  const realFixes = fixes.filter((f) => !(f.file || '').startsWith('tests/auto-generated/'));
  if (realFixes.length === 0) return '';
  const blocks = realFixes.map((f) => {
    const issueList = (f.issues || []).map((i) => `  - ✅ ${i}`).join('\n');
    const count = (f.issues || []).length;
    return `<details>\n<summary><strong>${f.file}</strong> — ${count} fix${count !== 1 ? 'es' : ''}</summary>\n\n${issueList}\n</details>`;
  });
  return ['### Fixed files', '', ...blocks].join('\n\n');
}

/**
 * Render the regression-tests-added section.
 *
 * MOVE 8 (2026-10-15): this used to say each test "demonstrates the
 * original bug would have failed and the fix passes". No fix path ran
 * them — the hosted engine cannot execute a customer's project — so the
 * sentence was a claim nothing measured. The section now says what the
 * tests are (written, not run here) and points at the Test run section,
 * which says what WAS executed.
 */
function renderRegressionTests(fixes) {
  if (!Array.isArray(fixes)) return '';
  const tests = fixes.filter((f) => (f.file || '').startsWith('tests/auto-generated/'));
  if (tests.length === 0) return '';
  const lines = tests.map((t) => {
    const sourceMatch = (t.issues || []).join(' ').match(/Regression test for (.+)/);
    const source = sourceMatch ? sourceMatch[1] : '(unknown source)';
    return `- \`${t.file}\` — covers \`${source}\``;
  });
  const plural = tests.length !== 1;
  return [
    '### Regression tests added',
    '',
    `The fix engine wrote ${tests.length} new regression test${plural ? 's' : ''} for the fixed code. ${plural ? 'They were' : 'It was'} written, not run, by GateTest: nothing here shows ${plural ? 'them' : 'it'} failing on the old code or passing on the new. Run ${plural ? 'them' : 'it'} in your CI before you merge — **Test run** below says what was executed.`,
    '',
    ...lines,
  ].join('\n');
}

/**
 * Shape markers (design law: severity by shape, never by colour).
 *   ● ok   ◐ shipped with a note   ■ withheld / failing   ◌ not checked
 */
const MARK = Object.freeze({ ok: '●', note: '◐', stop: '■', unknown: '◌' });

/** Escape a cell for a markdown table: pipes and newlines would break the row. */
function cell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** Wrap command output in a fence it cannot close early. */
function fenced(text) {
  const body = String(text ?? '').replace(/```/g, "'''");
  return ['```', body || '(no output)', '```'].join('\n');
}

/**
 * Render the symptom-patch check — the fake-fix detector's verdict on every
 * change in the PR, plus its line count against this run's cap.
 *
 * `fixProof` is the plain data `judgeFixes()` (src/core/fix-proof.js)
 * returns. Absent = this run never judged its diffs, and the section says
 * so rather than staying silent (a missing check never reads as a pass).
 *
 * `fixProof.rules` is the detector's own list of the shapes that withhold a
 * change and the shapes that only note one (describePatternRules in
 * src/modules/fake-fix-detector.js). The body names shapes ONLY from it:
 * the review of PR #6521 (2026-10-16) found a typed list promising that a
 * stubbed return and an emptied catch were withheld, when the detector
 * flags the first and matches the second only in its one-line form.
 *
 * @param {{ lineCap?: number|null, rules?: { withholds: string[], notes?: string[] }, verdicts?: Array<{ file: string, state: string, added?: number|null, removed?: number|null, linesChanged?: number|null, findings?: Array<{ title: string, line?: number, severity?: string }>, reason?: string|null }> }} [fixProof]
 * @returns {string}
 */
function renderFixProof(fixProof) {
  const head = ['### Symptom-patch check', ''];
  const verdicts = fixProof && Array.isArray(fixProof.verdicts) ? fixProof.verdicts : null;
  if (!verdicts) {
    return [...head, `${MARK.unknown} **Not checked.** This run did not pass its changes through the fake-fix detector. Read the diff for skipped tests, emptied catch blocks and stubbed returns before you merge.`].join('\n');
  }
  if (verdicts.length === 0) {
    return [...head, `${MARK.unknown} **Not checked.** There were no changes to judge.`].join('\n');
  }
  const count = (state) => verdicts.filter((v) => v.state === state).length;
  const capLine = fixProof.lineCap
    ? `A change to an existing file is capped at ${fixProof.lineCap} lines (added + removed) in this run.`
    : 'No lines-changed cap applied to this run.';
  const rows = verdicts.map((v) => {
    const lines = Number.isFinite(v.linesChanged) ? `+${v.added} −${v.removed}` : '—';
    const firstFinding = (v.findings || [])[0];
    const findingText = firstFinding
      ? `${firstFinding.title}${firstFinding.line ? ` (line ${firstFinding.line})` : ''}${v.findings.length > 1 ? ` + ${v.findings.length - 1} more` : ''}`
      : '';
    let verdict;
    if (v.state === 'clean') verdict = `${MARK.ok} clean`;
    else if (v.state === 'flagged') verdict = `${MARK.note} shipped, review: ${findingText}`;
    else if (v.state === 'withheld') verdict = `${MARK.stop} withheld — ${v.reason || findingText || 'blocked'}`;
    else verdict = `${MARK.unknown} not checked — ${v.reason || 'no reason recorded'}`;
    return `| \`${cell(v.file)}\` | ${lines} | ${cell(verdict)} |`;
  });
  const rules = fixProof.rules && Array.isArray(fixProof.rules.withholds) ? fixProof.rules : null;
  const ruleLines = rules
    ? [
      `A change is **withheld** — it is **not** in this PR — when the fake-fix detector finds one of these line shapes in it: ${rules.withholds.join('; ')}. ${capLine}`,
      '',
      `These ship with a note for you to review: ${(rules.notes || []).join('; ')}.`,
      '',
      'The detector matches each shape line by line in the diff, so a symptom patch of another shape passes it: a catch emptied across several lines, or one that now returns a placeholder, matches none of them. ● clean means none of these shapes was found, not that the change is right — read the diff.',
    ]
    : [
      `A change with a blocking finding is withheld: it is **not** in this PR. ${capLine}`,
      '',
      'The detector matches known line shapes only. ● clean means none was found, not that the change is right — read the diff.',
    ];
  return [
    ...head,
    ...ruleLines,
    '',
    `${count('clean')} clean · ${count('flagged')} shipped with a note · ${count('withheld')} withheld · ${count('not-checked')} not checked`,
    '',
    '| File | Lines | Verdict |',
    '| --- | --- | --- |',
    ...rows,
  ].join('\n');
}

/**
 * Render what was executed to prove the fix — before and after output of
 * the same command — or, when nothing could be run, say exactly that.
 *
 * @param {{ state: 'ran'|'not-run', reason?: string, notRun?: string[], runs?: Array<{ label: string, command?: string, before?: { passed: boolean, output?: string } | null, after: { passed: boolean, output?: string } }> }} [testRun]
 *   `notRun` — changes in a `ran` run that no test was executed against.
 * @returns {string}
 */
function renderTestRun(testRun) {
  const head = ['### Test run', ''];
  if (!testRun || testRun.state !== 'ran' || !Array.isArray(testRun.runs) || testRun.runs.length === 0) {
    const reason = testRun && testRun.reason ? testRun.reason : 'this fix run did not execute your tests';
    return [...head, `${MARK.unknown} **Not run** — ${reason}. Nothing in this PR has been shown to pass your test suite; run it before you merge.`].join('\n');
  }
  const rows = [];
  const details = [];
  for (const r of testRun.runs) {
    const before = r.before ? (r.before.passed ? 'passed' : 'failed') : 'not run';
    const after = r.after && r.after.passed ? 'passed' : 'failed';
    let verdict;
    if (after === 'failed') verdict = `${MARK.stop} still failing after the fix`;
    else if (before === 'failed') verdict = `${MARK.ok} failed before, passes after`;
    else if (before === 'passed') verdict = `${MARK.note} passed before and after — this run does not show the bug`;
    else verdict = `${MARK.note} passes after; the before state was not run`;
    rows.push(`| ${cell(r.label)} | ${before} | ${after} | ${cell(verdict)} |`);
    const blocks = [`<details>\n<summary>${cell(r.label)} — output</summary>\n`];
    if (r.command) blocks.push(`Command: \`${String(r.command).replace(/`/g, "'")}\`\n`);
    if (r.before) blocks.push('Before the fix:', '', fenced(r.before.output), '');
    blocks.push('After the fix:', '', fenced(r.after && r.after.output), '', '</details>');
    details.push(blocks.join('\n'));
  }
  const notRun = Array.isArray(testRun.notRun) ? testRun.notRun.filter(Boolean) : [];
  const notRunLine = notRun.length > 0
    ? [`${MARK.unknown} **Not run** for ${notRun.length} change${notRun.length !== 1 ? 's' : ''}: ${notRun.map((f) => `\`${cell(f)}\``).join(', ')} — no test was executed against ${notRun.length !== 1 ? 'them' : 'it'}.`, '']
    : [];
  return [
    ...head,
    'The same command, run on the code before and after the change:',
    '',
    '| Run | Before | After | Verdict |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    ...notRunLine,
    ...details,
  ].join('\n');
}

/**
 * Render the CISO board-report attachment notice. Only used by the
 * Nuclear ($399) tier. Tells the customer the report shipped in the PR
 * diff and what's inside it. No emojis (Bible rule).
 *
 * @param {Object} opts
 * @param {string}  opts.path             Repo path the report was committed to.
 * @param {string}  [opts.riskLevel]      One of LOW / MODERATE / ELEVATED / HIGH / CRITICAL.
 * @param {Object}  [opts.complianceGaps] { owasp, cis } arrays from generateCisoReport.
 * @param {Object}  [opts.counts]         { Critical, High, Medium, Low } finding counts.
 * @param {boolean} [opts.failed]         True if generation failed; renders a graceful placeholder.
 * @returns {string}
 */
function renderCisoReportSection({ path, riskLevel, complianceGaps, counts, failed } = {}) {
  if (failed) {
    return [
      '### Board-ready CISO report',
      '',
      'Report generation hit a transient error this run. The code fixes above shipped successfully — this advisory section is a heads-up that the supplementary CISO deliverable was not attached. Please contact support and we will regenerate it free of charge.',
    ].join('\n');
  }
  if (!path) return '';
  const owaspCount = complianceGaps && Array.isArray(complianceGaps.owasp) ? complianceGaps.owasp.length : 0;
  const cisCount = complianceGaps && Array.isArray(complianceGaps.cis) ? complianceGaps.cis.length : 0;
  const risk = riskLevel || 'see report';
  const sevLine = counts
    ? `${counts.Critical || 0} critical / ${counts.High || 0} high / ${counts.Medium || 0} medium / ${counts.Low || 0} low`
    : '';
  const lines = [
    '### Board-ready CISO report',
    '',
    `Attached at \`${path}\` in this PR diff. Covers OWASP Top 10 2021 (${owaspCount} categories implicated), CIS Controls v8 (${cisCount} controls implicated), and a 30/60/90-day remediation roadmap.`,
    '',
    `Overall risk level: **${risk}**${sevLine ? ` — ${sevLine}` : ''}.`,
    '',
    'Open the file in GitHub for the rendered markdown, or download and open in any browser via File > Print > Save as PDF for board distribution.',
  ];
  return lines.join('\n');
}

/**
 * Render the could-not-fix / advisory section from errors[].
 */
function renderErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return '';
  // A fix run's error lines carry a library's or a model's own text; the PR body gets the customer sentence.
  const lines = errors.map((e) => `- ${customerFixError(e, { markdown: true })}`);
  return ['### Advisory — items that did not fix cleanly', '', ...lines].join('\n');
}

/**
 * The full composer.
 *
 * @param {Object} opts
 * @param {Array<{ file, original, fixed, issues }>} opts.fixes
 * @param {string[]} [opts.errors]
 * @param {Record<string, { attempts: Array<object>, summary: string, success: boolean }>} [opts.attemptHistoryByFile]
 * @param {{ accepted: object[], rejected: object[], summary: string }} [opts.syntaxGate]
 * @param {{ summary?: string, skipped?: boolean, reason?: string, rolledBack?: object[] }} [opts.scannerGate]
 * @param {{ tests: object[], skipped: object[], summary: string }} [opts.testGen]
 * @param {Record<string, string[]>} [opts.originalFindingsByModule]
 * @param {Record<string, string[]>} [opts.postFixFindingsByModule]
 * @param {string} [opts.cveSection]  Pre-rendered CVE patches markdown section (from composeCveFixPrSection).
 * @param {Object} [opts.cisoReport]  Nuclear-tier CISO board-report descriptor.
 *   { path, riskLevel, complianceGaps, counts, failed }. See
 *   renderCisoReportSection for shape.
 * @param {Object} [opts.fixProof]  Symptom-patch verdicts from judgeFixes()
 *   (src/core/fix-proof.js). See renderFixProof. Absent → "Not checked".
 * @param {Object} [opts.testRun]   What was executed before/after the fix.
 *   See renderTestRun. Absent → "Not run".
 * @returns {string}  Markdown PR body, ready to hand to openPullRequest.
 */
function composePrBody(opts) {
  const {
    fixes = [],
    errors = [],
    attemptHistoryByFile,
    syntaxGate,
    scannerGate,
    testGen,
    originalFindingsByModule,
    postFixFindingsByModule,
    cveSection,
    cisoReport,
    fixProof,
    testRun,
  } = opts || {};

  const realFixes = fixes.filter((f) => !(f.file || '').startsWith('tests/auto-generated/'));
  const totalIssuesFixed = realFixes.reduce((sum, f) => sum + ((f.issues || []).length), 0);
  const filesFixed = realFixes.length;
  const testsAdded = fixes.filter((f) => (f.file || '').startsWith('tests/auto-generated/')).length;

  const sections = [];

  // Header
  sections.push(`## GateTest Auto-Fix Report`);
  sections.push('');

  // Severity-weighted summary badge — top of the report so reviewers
  // immediately see the severity breakdown without scrolling.
  const origFindings = Array.isArray(originalFindingsByModule)
    ? originalFindingsByModule
    : Object.values(originalFindingsByModule || {}).flat();
  const sevErrors = origFindings.filter((f) => f && (f.severity === 'error' || f.passed === false && !f.severity)).length;
  const sevWarnings = origFindings.filter((f) => f && f.severity === 'warning').length;
  const sevInfo = origFindings.filter((f) => f && f.severity === 'info').length;
  const sevParts = [];
  if (sevErrors > 0) sevParts.push(`🔴 **${sevErrors} error${sevErrors !== 1 ? 's' : ''}**`);
  if (sevWarnings > 0) sevParts.push(`🟡 **${sevWarnings} warning${sevWarnings !== 1 ? 's' : ''}**`);
  if (sevInfo > 0) sevParts.push(`ℹ️ ${sevInfo} info`);
  if (sevParts.length > 0) {
    sections.push(sevParts.join(' · '));
    sections.push('');
  }

  const headlineParts = [];
  if (totalIssuesFixed > 0) headlineParts.push(`**${totalIssuesFixed} issue${totalIssuesFixed !== 1 ? 's' : ''} fixed** across **${filesFixed} file${filesFixed !== 1 ? 's' : ''}**`);
  if (testsAdded > 0) headlineParts.push(`**${testsAdded} regression test${testsAdded !== 1 ? 's' : ''} added**`);
  if (headlineParts.length > 0) {
    sections.push(`> ${headlineParts.join(' · ')} — checked before commit (see the gates below).`);
    sections.push('');
  }
  const proofRan = Boolean(fixProof && Array.isArray(fixProof.verdicts) && fixProof.verdicts.length > 0);
  const proofListed = proofRan && Boolean(fixProof.rules && Array.isArray(fixProof.rules.withholds));
  const checks = proofRan
    ? 'per-file re-attempt loop, syntax check, cross-file scanner re-check, and the symptom-patch check'
    : 'per-file re-attempt loop, syntax check and cross-file scanner re-check (the symptom-patch check did not run — see **Symptom-patch check**)';
  sections.push(`Every fix in this PR was generated by the AI fix engine and checked before commit: ${checks}. A fix that failed a check was withheld — it is not on your branch. **Test run** says whether any test was executed against these changes.`);

  // CVE patches (auto-patched without Claude — headline feature vs Dependabot)
  if (cveSection && cveSection.trim()) {
    sections.push('');
    sections.push(cveSection);
  }

  // Before/after scan
  const beforeAfter = renderBeforeAfterScan({ originalFindingsByModule, postFixFindingsByModule });
  if (beforeAfter) {
    sections.push('');
    sections.push(beforeAfter);
  }

  // Gates
  const gates = renderGateResults({ syntaxGate, scannerGate, testGen });
  if (gates) {
    sections.push('');
    sections.push(gates);
  }

  // Per-file attempt history
  const history = renderAttemptHistoryTable(attemptHistoryByFile);
  if (history) {
    sections.push('');
    sections.push(history);
  }

  // Fixed files
  const fixed = renderFixedFiles(fixes);
  if (fixed) {
    sections.push('');
    sections.push(fixed);
  }

  // Symptom-patch check — always rendered: "not checked" is a state, not silence.
  sections.push('');
  sections.push(renderFixProof(fixProof));

  // Regression tests
  const regTests = renderRegressionTests(fixes);
  if (regTests) {
    sections.push('');
    sections.push(regTests);
  }

  // Test run — always rendered: what was executed, or that nothing was.
  sections.push('');
  sections.push(renderTestRun(testRun));

  // CISO board-ready report — Nuclear tier only. Only rendered when the
  // route opts in by passing a cisoReport descriptor.
  if (cisoReport) {
    const ciso = renderCisoReportSection(cisoReport);
    if (ciso) {
      sections.push('');
      sections.push(ciso);
    }
  }

  // Advisory
  const adv = renderErrors(errors);
  if (adv) {
    sections.push('');
    sections.push(adv);
  }

  // How it works
  sections.push('');
  sections.push('### How GateTest works');
  sections.push('');
  sections.push('1. **Scan** — your repo runs through the GateTest modules in your tier.');
  sections.push('2. **Iterative fix loop** — for every finding, the fix engine attempts a fix, GateTest re-checks the file, and if quality drops, the AI sees the failure and tries again. Up to N attempts (default 3).');
  sections.push('3. **Syntax gate** — every accepted fix is parsed before commit. Broken-syntax fixes are rolled back, never shipped.');
  sections.push('4. **Cross-file scanner gate** — all accepted fixes are applied to a synthetic post-fix workspace and re-scanned together. Any fix that introduces a new finding the original scan didn\'t have is rolled back.');
  if (proofRan) {
    const against = proofListed ? 'the line shapes listed under **Symptom-patch check** above' : 'its symptom-patch line shapes';
    sections.push(`5. **Symptom-patch check** — the fake-fix detector matched every change against ${against}. A blocking shape withholds the change, as does a change larger than the run's lines-changed cap; the other shapes ship with a note. It does not catch every symptom patch — read the diff.`);
  } else {
    sections.push('5. **Symptom-patch check** — not run for this PR (see **Symptom-patch check** above). Read the diff for symptom patches before you merge.');
  }
  sections.push('6. **Regression tests** — where it can, the fix engine writes a test for the fixed code. **Test run** above says whether anything was executed; a test GateTest wrote but did not run is unproven until your CI runs it.');
  sections.push('7. **PR** — the surviving fixes (and tests) are committed to this branch. GateTest never auto-merges.');

  // Next steps
  sections.push('');
  sections.push('### Next steps');
  sections.push('');
  sections.push('- Review the changes in the **Files Changed** tab');
  sections.push('- Run your existing test suite locally to confirm everything is green');
  sections.push('- Merge when satisfied');

  // Footer
  sections.push('');
  sections.push('---');
  sections.push('');
  sections.push(`<sub>Scanned and fixed by <a href="${withRef(SITE_URL, 'pr-comment')}">GateTest</a> — 125 modules · AI-powered · verify-before-commit · per-scan pricing</sub>`);

  return sections.join('\n');
}

module.exports = {
  composePrBody,
  // Exported for tests / advanced callers.
  renderAttemptHistoryTable,
  renderGateResults,
  renderBeforeAfterScan,
  renderFixedFiles,
  renderRegressionTests,
  renderFixProof,
  renderTestRun,
  renderCisoReportSection,
  renderErrors,
};
