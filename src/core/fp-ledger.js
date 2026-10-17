'use strict';
/**
 * fp-ledger.js — ONE definition of the false-positive retraction ledger
 * (`docs/precision/retractions.json`, the Fifty, move 20): the shape of an
 * entry, the numbers derived from the entries, the offline SLA reading, and
 * "does the control-pair case this entry names still exist".
 *
 * Why one module (Doctrine §4): before 2026-10-15 the median lived in the
 * generator script, the shape lived only as assertions in the test, and the
 * per-entry check was `fs.existsSync(controlPairTest)` — a ledger entry kept
 * passing after every case in its file had been renamed or deleted, because
 * the FILE survived. The audit that found that also found the ledger frozen
 * at 11 entries on 2026-09-26 while #913, #924, #931, #934-#936 and #976 had
 * retracted rules since, and a /trust sentence saying the counter was
 * "regenerated at build time" while the website prebuild never ran the
 * generator. The generator, the website prebuild and the test now all read
 * this file.
 *
 * Everything here is pure (no fs, no network, no clock unless passed in), so
 * the generator is deterministic — the same entries always produce the same
 * bytes, and a build on a clean checkout dirties nothing.
 */

const { stripStringsAndComments } = require('./source-strip');
const { checkSla, SLA_DAYS } = require('./fp-sla-guard');

/**
 * What `reported.date` measures, per entry. The median on /trust is only as
 * honest as these dates, so each entry says which one it carries, and only
 * a date that IS the report times the fix. Measured 2026-10-15 on the
 * backfilled ledger: 68 self-found entries dated from their first fix commit
 * have a median of 0.6 h — folded into one median with the 23 report-dated
 * ones (5.9 h for #633, ~63 h for #771) they would have published "1.1 hours
 * to a fix", a number that measures how fast a commit merges, not how fast a
 * reported false positive is retracted.
 *
 * `lowerBound`: the date is no earlier than the report but may be later, so
 * a time measured from it under-counts. /trust says how many reports carry
 * one (review of PR #6530, 2026-10-16: the copy called all 23 "report time
 * on record" while 14 were issue-on-record).
 */
const REPORTED_BASES = Object.freeze({
  'issue-created': { timed: true, lowerBound: false, meaning: 'the creation time of the public issue that reported it' },
  'issue-on-record': { timed: true, lowerBound: true, meaning: 'the first commit in git history that records the issue as filed (the issue itself may be older, so this under-counts)' },
  'pr-created': { timed: false, lowerBound: false, meaning: 'self-found; the creation time of the PR that fixed it' },
  'first-fix-commit': { timed: false, lowerBound: false, meaning: 'self-found in triage or dogfood, or an issue whose filing time is not on record; the author time of the first commit of the fix' },
});

const MS_PER_HOUR = 1000 * 60 * 60;

function hoursBetween(fromIso, toIso) {
  return (new Date(toIso).getTime() - new Date(fromIso).getTime()) / MS_PER_HOUR;
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

const isValidDate = (s) => typeof s === 'string' && !Number.isNaN(new Date(s).getTime());
const isRetracted = (e) => Boolean(e && e.retracted && e.retracted.date);
const entriesOf = (ledger) => (ledger && Array.isArray(ledger.entries) ? ledger.entries : []);

/** True when the entry's reported date is the report itself, so it can time the fix. */
const isTimed = (e) => Boolean(e && e.reported
  && Object.prototype.hasOwnProperty.call(REPORTED_BASES, e.reported.basis) && REPORTED_BASES[e.reported.basis].timed);

/**
 * The timed REPORTS: one per reported issue, however many rule entries it
 * split into. Review of PR #6530 (2026-10-16): the 23 timed entries came from
 * 4 reports, #771 alone was 13 of them, so a per-entry median was #771's
 * 61.6 h — one report outvoting three. A report is timed only when every
 * rule it named is retracted; its time runs from its report date to its LAST
 * retraction (when the reporter's false positive was actually gone). Entries
 * with no issue number are one report each.
 * @returns {{hours:number, rules:number, lowerBound:boolean}[]}
 */
function timedReports(entries) {
  const groups = new Map();
  entries.forEach((e, i) => {
    if (!isTimed(e) || !isValidDate(e.reported.date)) return;
    const key = Number.isInteger(e.reported.issue) ? `issue:${e.reported.issue}` : `entry:${i}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  });
  const reports = [];
  for (const group of groups.values()) {
    if (!group.every((e) => isRetracted(e) && isValidDate(e.retracted.date))) continue; // still open
    const reportedAt = Math.min(...group.map((e) => new Date(e.reported.date).getTime()));
    const fixedAt = Math.max(...group.map((e) => new Date(e.retracted.date).getTime()));
    const hours = (fixedAt - reportedAt) / MS_PER_HOUR;
    if (!Number.isFinite(hours) || hours < 0) continue;
    reports.push({ hours, rules: group.length, lowerBound: group.some((e) => REPORTED_BASES[e.reported.basis].lowerBound) });
  }
  return reports;
}

/**
 * The derived numbers. The median and the SLA count are over timed REPORTS
 * (see timedReports and REPORTED_BASES); self-found retractions are counted,
 * never timed. `asOf` is the latest date any entry carries — never the wall
 * clock — so regenerating an unchanged ledger is a no-op.
 * @returns {{reportedCount:number, retractedCount:number, openCount:number, timedReportCount:number,
 *   timedRuleCount:number, lowerBoundReportCount:number, untimedCount:number, medianHoursToFix:number|null,
 *   pastSlaCount:number, slaDays:number, asOf:string|null}}
 */
function computeStats(ledger) {
  const entries = entriesOf(ledger);
  const retracted = entries.filter(isRetracted);
  const reports = timedReports(entries);
  const hours = reports.map((r) => r.hours);
  const dates = entries
    .flatMap((e) => [e && e.reported && e.reported.date, e && e.retracted && e.retracted.date])
    .filter(isValidDate)
    .map((d) => new Date(d).getTime());
  return {
    reportedCount: entries.length,
    retractedCount: retracted.length,
    openCount: entries.length - retracted.length,
    timedReportCount: reports.length,
    timedRuleCount: reports.reduce((n, r) => n + r.rules, 0),
    lowerBoundReportCount: reports.filter((r) => r.lowerBound).length,
    untimedCount: retracted.filter((e) => !isTimed(e)).length,
    medianHoursToFix: hours.length > 0 ? Math.round(median(hours) * 10) / 10 : null,
    pastSlaCount: hours.filter((h) => h > SLA_DAYS * 24).length,
    slaDays: SLA_DAYS,
    asOf: dates.length > 0 ? new Date(Math.max(...dates)).toISOString() : null,
  };
}

/** The keys `computeStats` owns — the ledger's and the website copy's derived fields. */
const STAT_KEYS = Object.freeze(Object.keys(computeStats({ entries: [] })));

/**
 * Problems with one entry, as sentences (empty = valid). An entry with no
 * `retracted` is an OPEN report: it needs only `rule` and `reported`, and the
 * offline SLA check below is what keeps it from sitting there.
 */
function validateEntry(entry) {
  const problems = [];
  if (!entry || typeof entry !== 'object') return ['entry is not an object'];
  const who = typeof entry.rule === 'string' && entry.rule ? entry.rule : JSON.stringify(entry).slice(0, 80);
  if (typeof entry.rule !== 'string' || entry.rule.length === 0) problems.push(`${who}: rule must be a non-empty string`);
  if (!entry.reported || !isValidDate(entry.reported.date)) problems.push(`${who}: reported.date must be a valid date`);
  if (entry.reported && !Object.prototype.hasOwnProperty.call(REPORTED_BASES, entry.reported.basis)) {
    problems.push(`${who}: reported.basis must be one of ${Object.keys(REPORTED_BASES).join(', ')}`);
  }
  if (entry.reported && entry.reported.issue != null && !Number.isInteger(entry.reported.issue)) {
    problems.push(`${who}: reported.issue must be an issue number or null`);
  }
  if (entry.retracted == null) return problems;
  if (!isValidDate(entry.retracted.date)) problems.push(`${who}: retracted.date must be a valid date`);
  if (!Number.isInteger(entry.retracted.pr)) problems.push(`${who}: retracted.pr must be a PR number`);
  if (typeof entry.controlPairTest !== 'string' || !entry.controlPairTest) problems.push(`${who}: a retraction needs controlPairTest`);
  if (typeof entry.controlPairCase !== 'string' || !entry.controlPairCase) problems.push(`${who}: a retraction needs controlPairCase — the exact test title that pins it`);
  if (entry.reported && isValidDate(entry.reported.date) && isValidDate(entry.retracted.date)
    && hoursBetween(entry.reported.date, entry.retracted.date) < 0) {
    problems.push(`${who}: retracted before it was reported (#${entry.retracted.pr})`);
  }
  return problems;
}

// `it(` / `test(` / `describe(` (and their .only/.skip/.todo forms) followed
// by a quoted title. Template titles are read too, but one holding `${…}` is
// computed at run time and can never be named exactly, so it is skipped.
// The callee may not follow a `.`: `/x/.test('…')` is a regex, not a case.
const TITLE_RE = /(?<![\w$.])(?:it|test|describe)(?:\.(?:only|skip|todo))?\s*\(\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;

/**
 * The literal test titles a node:test file declares. A call that sits inside
 * a comment or a string is not a test — the call token must be code in the
 * masked twin (the stripper is offset-preserving, so the index carries over).
 * @param {string} source
 * @returns {string[]}
 */
function testCaseTitles(source) {
  const masked = stripStringsAndComments(source);
  const titles = [];
  for (const m of source.matchAll(TITLE_RE)) {
    if (masked[m.index] !== source[m.index]) continue; // the callee is inside a comment or string
    const [, quote, body] = m;
    if (quote === '`' && body.includes('${')) continue;
    titles.push(body.replace(/\\([\s\S])/g, '$1'));
  }
  return titles;
}

/**
 * Every retracted entry whose named case is not declared in its file.
 * `readFile(rel)` returns the file's text, or null when it does not exist.
 * @returns {{rule:string, pr:number|undefined, controlPairTest:string, controlPairCase:string, why:string}[]}
 */
function missingControlPairCases(ledger, readFile) {
  const missing = [];
  const titlesByFile = new Map();
  for (const e of entriesOf(ledger).filter(isRetracted)) {
    const where = { rule: e.rule, pr: e.retracted.pr, controlPairTest: e.controlPairTest, controlPairCase: e.controlPairCase };
    if (!titlesByFile.has(e.controlPairTest)) {
      const text = readFile(e.controlPairTest);
      titlesByFile.set(e.controlPairTest, text == null ? null : new Set(testCaseTitles(text)));
    }
    const titles = titlesByFile.get(e.controlPairTest);
    if (titles == null) missing.push({ ...where, why: 'the test file does not exist' });
    else if (!titles.has(e.controlPairCase)) missing.push({ ...where, why: 'no test with this exact title in the file' });
  }
  return missing;
}

/**
 * The offline SLA check: an OPEN entry in the ledger (reported, not yet
 * retracted) older than SLA_DAYS is a breach. Needs no network, so it runs
 * in every gate; the live check against the issue tracker stays opt-in.
 * @returns {{ ok:boolean, open:number, breaches:{rule:string, issue:number|null, ageDays:number}[] }}
 */
function checkLedgerSla(ledger, now = new Date()) {
  const open = entriesOf(ledger).filter((e) => e && !isRetracted(e) && e.reported && isValidDate(e.reported.date));
  const result = checkSla(open.map((e, i) => ({ number: i, createdAt: e.reported.date, labels: [] })), now);
  return {
    ok: result.ok,
    open: open.length,
    breaches: result.breaches.map((b) => ({ rule: open[b.number].rule, issue: open[b.number].reported.issue ?? null, ageDays: b.ageDays })),
  };
}

module.exports = {
  REPORTED_BASES,
  STAT_KEYS,
  hoursBetween,
  median,
  computeStats,
  validateEntry,
  testCaseTitles,
  missingControlPairCases,
  checkLedgerSla,
};
