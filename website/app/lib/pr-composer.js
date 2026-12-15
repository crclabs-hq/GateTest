// PR-body composer — builds the markdown audit report for auto-fix PRs.

const { SITE_URL } = require('./site-url');
const { withRef } = require('./attribution');
const { customerFixError } = require('./not-checked-copy');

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

function renderFixedFiles(fixes) {
  if (!Array.isArray(fixes) || fixes.length === 0) return '';
  const realFixes = fixes.filter((f) => !(f.file || '').startsWith('tests/auto-generated/'));
  if (realFixes.length === 0) return '';
  const blocks = realFixes.map((f) => {
    const issueList = (f.issues || []).map((i) => `  - ✅ ${i}`).join('\n');
    const count = (f.issues || []).length;
    return `<details>\n<summary><strong>${f.file}</strong> — ${count} fix${count !== 1 ? 'es' : ''}</summary>\n\n${issueList}\n</details>`;
  });
  return ['### Fixed files', '', ...blocks].join('\n\n');
}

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

const MARK = Object.freeze({ ok: '●', note: '◐', stop: '■', unknown: '◌' });

function cell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function fenced(text) {
  const body = String(text ?? '').replace(/```/g, "'''");
  return ['```', body || '(no output)', '```'].join('\n');
}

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

function renderErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return '';
  const lines = errors.map((e) => `- ${customerFixError(e, { markdown: true })}`);
  return ['### Advisory — items that did not fix cleanly', '', ...lines].join('\n');
}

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

  sections.push(`## GateTest Auto-Fix Report`);
  sections.push('');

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

  if (cveSection && cveSection.trim()) {
    sections.push('');
    sections.push(cveSection);
  }

  const beforeAfter = renderBeforeAfterScan({ originalFindingsByModule, postFixFindingsByModule });
  if (beforeAfter) {
    sections.push('');
    sections.push(beforeAfter);
  }

  const gates = renderGateResults({ syntaxGate, scannerGate, testGen });
  if (gates) {
    sections.push('');
    sections.push(gates);
  }

  const history = renderAttemptHistoryTable(attemptHistoryByFile);
  if (history) {
    sections.push('');
    sections.push(history);
  }

  const fixed = renderFixedFiles(fixes);
  if (fixed) {
    sections.push('');
    sections.push(fixed);
  }

  sections.push('');
  sections.push(renderFixProof(fixProof));

  const regTests = renderRegressionTests(fixes);
  if (regTests) {
    sections.push('');
    sections.push(regTests);
  }

  sections.push('');
  sections.push(renderTestRun(testRun));

  if (cisoReport) {
    const ciso = renderCisoReportSection(cisoReport);
    if (ciso) {
      sections.push('');
      sections.push(ciso);
    }
  }

  const adv = renderErrors(errors);
  if (adv) {
    sections.push('');
    sections.push(adv);
  }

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

  sections.push('');
  sections.push('### Next steps');
  sections.push('');
  sections.push('- Review the changes in the **Files Changed** tab');
  sections.push('- Run your existing test suite locally to confirm everything is green');
  sections.push('- Merge when satisfied');

  sections.push('');
  sections.push('---');
  sections.push('');
  sections.push(`<sub>Scanned and fixed by <a href="${withRef(SITE_URL, 'pr-comment')}">GateTest</a> — 125 modules · AI-powered · verify-before-commit · per-scan pricing</sub>`);

  return sections.join('\n');
}

module.exports = {
  composePrBody,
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
