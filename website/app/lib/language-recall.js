'use strict';
/**
 * Language recall — the one definition of the published per-language table.
 *
 * scripts/language-recall.js runs the Go, Python, Java and Rust line rules
 * over reliability-corpus/language-recall/ (planted bugs from public
 * write-ups, each beside the quiet idiom it resembles) and writes
 * website/app/data/language-recall.json. /precision renders that file
 * through this module, so the shape the script writes and the shape the
 * page reads cannot drift (Doctrine §4).
 *
 *   validateLanguageRecall(doc)  every problem with a document, [] = valid
 *   buildLanguageTable(doc)      { state: 'measured', rows } or
 *                                { state: 'not-measured', reason } — a
 *                                document that cannot be read never
 *                                renders as a table of zeros (Doctrine §1)
 *   percent(n, d)                "86%", or null when d is 0
 *
 * Pure: no I/O. tests/language-recall.test.js drives it with broken
 * documents as well as the committed one.
 */

/**
 * @typedef {{ id: string, title: string, source: { title: string, url: string }, why: string | null }} LanguageMiss
 * @typedef {{
 *   language: string, displayName: string, cases: number,
 *   caught: number, expected: number, recall: string | null,
 *   falsePositives: number, precision: string | null,
 *   quietCasesClean: number, quietCases: number, misses: LanguageMiss[]
 * }} LanguageRow
 * @typedef {{ state: 'measured', rows: LanguageRow[] } | { state: 'not-measured', reason: string }} LanguageTable
 */

const SCHEMA_VERSION = 1;
const SOURCE = 'scripts/language-recall.js';

const isCount = (v) => Number.isInteger(v) && v >= 0;
const isText = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * Whole-number percentage, or null when there is nothing to divide by.
 * @param {unknown} n
 * @param {unknown} d
 * @returns {string | null}
 */
function percent(n, d) {
  if (!isCount(n) || !isCount(d) || d === 0) return null;
  return `${Math.round((n / d) * 100)}%`;
}

function validateCaseRow(r, where) {
  const errors = [];
  if (!isText(r.id) || !isText(r.title)) errors.push(`${where}: id and title are required`);
  if (!r.source || !isText(r.source.title) || !/^https:\/\//.test(r.source.url || '')) errors.push(`${where}: source needs a title and an https url`);
  if (!isCount(r.expected) || !isCount(r.caught) || r.caught > r.expected) errors.push(`${where}: caught must be a count no larger than expected`);
  if (!Array.isArray(r.missedRules) || !Array.isArray(r.falsePositives)) errors.push(`${where}: missedRules and falsePositives must be lists`);
  return errors;
}

function validateLanguage(l, i) {
  const where = `languages[${i}]`;
  if (!l || typeof l !== 'object') return [`${where} is not an object`];
  const errors = [];
  if (!isText(l.language) || !isText(l.displayName)) errors.push(`${where}: language and displayName are required`);
  for (const k of ['cases', 'expected', 'caught', 'falsePositives', 'quietCases', 'quietCasesClean']) {
    if (!isCount(l[k])) errors.push(`${where}.${k} must be a non-negative integer`);
  }
  if (isCount(l.caught) && isCount(l.expected) && l.caught > l.expected) errors.push(`${where}: caught exceeds expected`);
  if (!Array.isArray(l.caseRows) || l.caseRows.length !== l.cases) errors.push(`${where}: caseRows must list every case`);
  else l.caseRows.forEach((r, j) => errors.push(...validateCaseRow(r, `${where}.caseRows[${j}]`)));
  return errors;
}

/**
 * Every problem with a document, [] when it can be rendered.
 * @param {unknown} doc
 * @returns {string[]}
 */
function validateLanguageRecall(doc) {
  if (!doc || typeof doc !== 'object') return ['document is not an object'];
  const errors = [];
  if (doc.schemaVersion !== SCHEMA_VERSION) errors.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (!isText(doc.generatedAt) || Number.isNaN(Date.parse(doc.generatedAt))) errors.push('generatedAt must be a date');
  if (!Array.isArray(doc.languages) || doc.languages.length === 0) errors.push('languages must be a non-empty list');
  else doc.languages.forEach((l, i) => errors.push(...validateLanguage(l, i)));
  return errors;
}

/**
 * The rendered table. Precision is "not measurable" when nothing fired at
 * all — zero findings is not 100% precise, it is no evidence.
 * @param {unknown} doc
 * @returns {LanguageTable}
 */
function buildLanguageTable(doc) {
  const errors = validateLanguageRecall(doc);
  if (errors.length > 0) {
    return { state: 'not-measured', reason: `The language table could not be read: ${errors[0]}.` };
  }
  const rows = doc.languages.map((l) => ({
    language: l.language,
    displayName: l.displayName,
    cases: l.cases,
    caught: l.caught,
    expected: l.expected,
    recall: percent(l.caught, l.expected),
    falsePositives: l.falsePositives,
    precision: percent(l.caught, l.caught + l.falsePositives),
    quietCasesClean: l.quietCasesClean,
    quietCases: l.quietCases,
    misses: l.caseRows.filter((r) => r.caught < r.expected).map((r) => ({
      id: r.id,
      title: r.title,
      source: r.source,
      why: r.lineRuleLimit || null,
    })),
  }));
  return { state: 'measured', rows };
}

module.exports = { SCHEMA_VERSION, SOURCE, percent, validateLanguageRecall, buildLanguageTable };
