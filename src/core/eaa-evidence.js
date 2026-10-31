'use strict';
/**
 * European Accessibility Act evidence (GT-D.14 part C): the accessibility
 * module's findings, each mapped to the WCAG 2.1 success criteria it is
 * evidence against (EN 301 549 v3.2.1 clause 9 incorporates WCAG 2.1 AA),
 * plus a DRAFT accessibility statement for the customer to complete.
 *
 * Wording is evidence, never a verdict: nothing here says a site meets or
 * fails the Act. Two states: `checked` (the module audited markup or CSS) and
 * `not_checked` (it did not run, was skipped, or had nothing to audit). A clean
 * `checked` run still lists which criteria were looked at.
 */

const CRITERIA = Object.freeze({
  '1.1.1': { name: 'Non-text Content', level: 'A' },
  '1.3.1': { name: 'Info and Relationships', level: 'A' },
  '1.4.3': { name: 'Contrast (Minimum)', level: 'AA' },
  '1.4.6': { name: 'Contrast (Enhanced)', level: 'AAA' },
  '2.3.3': { name: 'Animation from Interactions', level: 'AAA' },
  '2.4.1': { name: 'Bypass Blocks', level: 'A' },
  '2.4.3': { name: 'Focus Order', level: 'A' },
  '2.4.6': { name: 'Headings and Labels', level: 'AA' },
  '2.4.7': { name: 'Focus Visible', level: 'AA' },
  '3.1.1': { name: 'Language of Page', level: 'A' },
  '3.3.2': { name: 'Labels or Instructions', level: 'A' },
  '4.1.2': { name: 'Name, Role, Value', level: 'A' },
});

/** One definition: accessibility-module rule id (`a11y:<rule>:...`) -> criteria. */
const RULE_CRITERIA = Object.freeze({
  'img-alt': ['1.1.1'],
  'input-label': ['1.3.1', '3.3.2', '4.1.2'],
  'heading-hierarchy': ['1.3.1', '2.4.6'],
  'invalid-role': ['4.1.2'],
  'html-lang': ['3.1.1'],
  'landmark-main': ['1.3.1', '2.4.1'],
  'tabindex-positive': ['2.4.3'],
  'focus-outline': ['2.4.7'],
  'reduced-motion-css': ['2.3.3'],
  'reduced-motion-js': ['2.3.3'],
  // The module's threshold is the enhanced 7:1 ratio: every contrast finding evidences 1.4.6;
  // 1.4.3 (AA) is added per finding from its measured ratio (see criteriaFor).
  'contrast-static': ['1.4.6'],
  'contrast-live': ['1.4.6'],
});

const NOT_ASSESSED = Object.freeze([
  'This is supporting evidence only: it does not establish that a product or service meets the European Accessibility Act (Directive (EU) 2019/882), EN 301 549 or WCAG 2.1 AA.',
  'Manual testing is not covered: keyboard-only walkthroughs, reading order, the meaning of alternative text and clarity of language need a person.',
  'Assistive-technology testing is not covered: no screen reader, magnifier, switch or voice-control software was run.',
  'Non-web content is not covered: native apps, documents such as PDF, media captions and audio description, hardware, and EN 301 549 clauses other than the web clause.',
  'Only what the accessibility module checks is evidenced; every WCAG 2.1 criterion not listed under "criteria" was not checked.',
  'The accessibility statement is a draft template: the customer must complete, verify and own every statement in it.',
]);

const ruleOf = (name) => { const p = String(name || '').split(':'); return p[0] === 'a11y' ? p[1] : null; };
const criterion = (id) => ({ id, ...CRITERIA[id] });
/**
 * The criteria ONE finding is evidence against. Contrast adds 1.4.3 (AA) only
 * when the measured ratio is under the AA floor: under 3 for any size, or under
 * 4.5 when the text is KNOWN to be normal size (the live path knows; static does not).
 * No parsable ratio: 1.4.6 only.
 */
function criteriaFor(rule, check) {
  const ids = [...RULE_CRITERIA[rule]];
  if (rule === 'contrast-static' || rule === 'contrast-live') {
    const ratio = typeof check.contrastRatio === 'number' && Number.isFinite(check.contrastRatio) ? check.contrastRatio : null;
    if (ratio !== null && (ratio < 3 || (ratio < 4.5 && check.isLargeText === false))) ids.unshift('1.4.3');
  }
  return ids;
}

const NOTHING_RE = /skipp|not applicable|nothing to audit|SPA shell|No URL|No HTML\/template/i;

/** Messages saying part (or all) of the audit did not happen, from passing info checks and not-checked markers. */
function limitationsOf(mod) {
  const out = [];
  for (const c of mod.checks || []) {
    const rule = ruleOf(c.name);
    const info = c.passed && ['files', 'live-summary', 'contrast-live'].includes(rule) && NOTHING_RE.test(String(c.message));
    if (info || (!c.passed && c.notChecked)) out.push(String(c.message || c.name));
  }
  return out;
}

/** Pure: the evidence object from a run's `results`. */
function buildEaaEvidence(results) {
  const mod = (results || []).find((r) => r && r.module === 'accessibility');
  const base = { standard: 'WCAG 2.1 AA (EN 301 549 v3.2.1 clause 9)', criteria: [], beyondAaBaseline: [], findings: [], unmapped: [], limitations: [] };
  if (!mod || mod.status === 'skipped') {
    return { ...base, status: 'not_checked', reason: 'the accessibility module did not run in this scan (not selected, or skipped); no accessibility evidence was produced' };
  }
  const limitations = limitationsOf(mod);
  const checks = mod.checks || [];
  const fails = checks.filter((c) => c && !c.passed && !c.notChecked && !c.suppressed);
  const nothingAudited = checks.some((c) => c && (c.passed ? ruleOf(c.name) === 'files' : c.notChecked));
  // A failed module carries `error` = a summary of its findings; only a crash (no checks at all) means nothing was audited.
  const crashed = checks.length === 0 && !!mod.error;
  if (crashed || (nothingAudited && fails.length === 0)) {
    return { ...base, status: 'not_checked', reason: limitations[0] || `the accessibility module could not audit anything: ${mod.error}`, limitations };
  }
  const counts = {};
  const findings = [];
  const unmapped = [];
  for (const c of fails) {
    const rule = ruleOf(c.name);
    const ids = RULE_CRITERIA[rule] && criteriaFor(rule, c);
    const f = { rule, check: c.name, file: c.file || null, line: c.line || null, severity: c.severity || null, message: String(c.message || '').slice(0, 300) };
    if (!ids) { unmapped.push(f); continue; }
    for (const id of ids) counts[id] = (counts[id] || 0) + 1;
    findings.push({ ...f, criteria: ids.map(criterion) });
  }
  // 1.4.3 is added per finding by criteriaFor, so it is not in RULE_CRITERIA but is looked at.
  const tested = [...new Set([...Object.values(RULE_CRITERIA).flat(), '1.4.3'])].sort();
  const rows = tested.map((id) => ({ ...criterion(id), findings: counts[id] || 0 }));
  // A and AA are the EN 301 549 baseline; AAA is reported apart so it is never read as a baseline claim.
  return { ...base, status: 'checked', reason: null, criteria: rows.filter((r) => r.level !== 'AAA'), beyondAaBaseline: rows.filter((r) => r.level === 'AAA'), findings, unmapped, limitations };
}

/** The DRAFT accessibility statement; every [TO COMPLETE] is the customer's to fill. */
function buildStatementDraft(evidence) {
  const withFindings = evidence.criteria.filter((c) => c.findings > 0);
  const beyond = evidence.beyondAaBaseline.filter((c) => c.findings > 0);
  const automated = evidence.status === 'checked'
    ? `An automated source check (GateTest accessibility module) looked at ${evidence.criteria.length} WCAG 2.1 A/AA criteria (the EN 301 549 baseline) and recorded ${withFindings.reduce((n, c) => n + c.findings, 0)} finding-to-criterion mapping(s)${withFindings.length ? ` against: ${withFindings.map((c) => c.id).join(', ')}` : ''}. Beyond that baseline it also looked at AAA criteria ${evidence.beyondAaBaseline.map((c) => c.id).join(', ')}${beyond.length ? `, with findings against: ${beyond.map((c) => c.id).join(', ')}` : ''}. It says nothing about criteria it did not check. [TO COMPLETE: add manual and assistive-technology results]`
    : `Automated evidence was not produced: ${evidence.reason}. [TO COMPLETE: add the results of your own assessment]`;
  return {
    status: 'DRAFT',
    notice: 'DRAFT for the customer to complete. GateTest wrote the automated-evidence paragraph only; every other field is a placeholder. Review with the person responsible for accessibility and with legal advice before publishing.',
    sections: {
      organisation: '[TO COMPLETE: legal name of the service provider or economic operator]',
      scope: '[TO COMPLETE: the products and services this statement covers, and their URLs]',
      standard: 'The target standard is EN 301 549 v3.2.1, which for web content incorporates WCAG 2.1 level AA. [TO COMPLETE: confirm the target]',
      statusOfAssessment: '[TO COMPLETE: describe how the status was determined: self-assessment, external audit, user testing]',
      automatedEvidence: automated,
      knownLimitations: '[TO COMPLETE: list content that is not accessible, the reason, and any accessible alternative]',
      disproportionateBurden: '[TO COMPLETE: only if you rely on an exemption, state it and justify it]',
      feedbackAndContact: '[TO COMPLETE: contact address or form for accessibility feedback]',
      enforcement: '[TO COMPLETE: the market surveillance authority competent in your Member State]',
      dateAndReview: '[TO COMPLETE: date of preparation and date of next review]',
    },
  };
}

module.exports = { buildEaaEvidence, buildStatementDraft, RULE_CRITERIA, CRITERIA, NOT_ASSESSED };
