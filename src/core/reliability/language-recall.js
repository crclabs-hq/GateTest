'use strict';
/**
 * Language recall — planted bugs from public write-ups, each beside the
 * quiet idiom it resembles, run through the line rules and counted.
 *
 * Why (2026-10-15, the Fifty move 11): the Go, Python, Java and Rust
 * modules are regex rules in src/core/universal-checker.js. One Go
 * known-bad fixture existed and none for the other three, and the only
 * corpus number was a blocking CEILING on real repositories — which a
 * scanner that finds nothing satisfies. Nobody could say how many real bugs
 * these rules catch, or how often they fire on the safe idiom beside one.
 *
 * Layout (reliability-corpus/language-recall/<language>/<case>/):
 *   case.json   title, source {title, url} of the public write-up, optional
 *               cwe, the bad and quiet file lists, the quiet idiom in words,
 *               and — for a bug no per-line rule can see — lineRuleLimit
 *   bad.<ext>   the bug; each buggy line is preceded by a comment line
 *               `gatetest-expect: <rule>` naming the rule that must fire
 *   quiet.<ext> the safe idiom; any finding here is a false positive
 *
 * Counting: an expectation is CAUGHT when its rule reports a warning or an
 * error on its line. Every other warning or error in the case — in the
 * quiet file or on an unmarked line of the bad file — is a FALSE POSITIVE.
 * Info-level lines pass and are not counted either way. Recall = caught /
 * expected; precision = caught / (caught + false positives).
 *
 * Pure apart from reading the corpus and running the checker; the script
 * (scripts/language-recall.js) prints and writes, the test
 * (tests/language-recall.test.js) holds the floors in
 * reliability-corpus/language-recall.json.
 */

const fs = require('fs');
const path = require('path');
const { LANGUAGE_SPECS, runLanguageChecks } = require('../universal-checker');

const MEASURED_LANGUAGES = Object.freeze(['go', 'python', 'java', 'rust']);
const CORPUS_DIR = path.join(__dirname, '..', '..', '..', 'reliability-corpus', 'language-recall');
const MARKER_RE = /^\s*(?:\/\/|#)\s*gatetest-expect:\s*(.+?)\s*$/;
const RULE_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Expectations in a bad file: each marker line names one or more rules
 * (comma-separated) for the next non-blank line that is not itself a
 * marker. Throws on a marker with nothing after it — a fixture that
 * cannot be measured must not read as measured.
 * @param {string} text
 * @returns {Array<{ rule: string, line: number }>}
 */
function parseExpectations(text) {
  const out = [];
  let pending = [];
  const lines = String(text).split(/\r?\n/);
  lines.forEach((line, i) => {
    const m = MARKER_RE.exec(line);
    if (m) {
      for (const rule of m[1].split(',').map((s) => s.trim())) {
        if (!RULE_NAME_RE.test(rule)) throw new Error(`line ${i + 1}: "${rule}" is not a rule name`);
        pending.push(rule);
      }
      return;
    }
    if (pending.length > 0 && line.trim() !== '') {
      for (const rule of pending) out.push({ rule, line: i + 1 });
      pending = [];
    }
  });
  if (pending.length > 0) throw new Error(`marker for ${pending.join(', ')} has no line after it`);
  return out;
}

/** Every problem with a case.json, [] when valid. */
function validateCaseMeta(meta) {
  const errors = [];
  const str = (v) => typeof v === 'string' && v.trim() !== '';
  const list = (v) => Array.isArray(v) && v.length > 0 && v.every(str);
  if (!meta || typeof meta !== 'object') return ['case.json is not an object'];
  if (!str(meta.title)) errors.push('title is missing');
  if (!meta.source || !str(meta.source.title)) errors.push('source.title is missing');
  if (!meta.source || !/^https:\/\/\S+$/.test(meta.source.url || '')) errors.push('source.url must be an https URL');
  if (meta.cwe !== undefined && !/^CWE-\d+$/.test(meta.cwe)) errors.push(`cwe "${meta.cwe}" is not CWE-<n>`);
  if (!list(meta.bad)) errors.push('bad must list at least one file');
  if (!list(meta.quiet)) errors.push('quiet must list at least one file');
  if (!str(meta.quietIdiom)) errors.push('quietIdiom is missing');
  if (meta.lineRuleLimit !== undefined && !str(meta.lineRuleLimit)) errors.push('lineRuleLimit must be text when present');
  return errors;
}

/** Files under `dir` (recursive) with one of `extensions`, as posix paths relative to `dir`. */
function sourceFiles(dir, extensions, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...sourceFiles(dir, extensions, r));
    else if (extensions.includes(path.extname(e.name).toLowerCase())) out.push(r);
  }
  return out.sort();
}

/**
 * Load and validate every case. A case that cannot be measured throws with
 * its id: silently dropping it would raise recall by shrinking the corpus.
 */
function loadCases(corpusDir = CORPUS_DIR) {
  const cases = [];
  for (const language of MEASURED_LANGUAGES) {
    const langDir = path.join(corpusDir, language);
    if (!fs.existsSync(langDir)) throw new Error(`${language}: no fixtures at ${langDir}`);
    const ids = fs.readdirSync(langDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    for (const name of ids) {
      const id = `${language}/${name}`;
      const dir = path.join(langDir, name);
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'), 'utf8'));
      const errors = validateCaseMeta(meta);
      const listed = [...meta.bad || [], ...meta.quiet || []].sort();
      const present = sourceFiles(dir, LANGUAGE_SPECS[language].extensions);
      if (JSON.stringify(listed) !== JSON.stringify(present)) errors.push(`files on disk ${present.join(', ')} differ from bad + quiet ${listed.join(', ')}`);
      if (errors.length > 0) throw new Error(`${id}: ${errors.join('; ')}`);
      const expectations = [];
      for (const file of meta.bad) {
        for (const e of parseExpectations(fs.readFileSync(path.join(dir, file), 'utf8'))) expectations.push({ file, ...e });
      }
      for (const file of meta.quiet) {
        if (parseExpectations(fs.readFileSync(path.join(dir, file), 'utf8')).length > 0) throw new Error(`${id}: ${file} is a quiet file but carries a gatetest-expect marker`);
      }
      if (expectations.length === 0) throw new Error(`${id}: the bad files carry no gatetest-expect marker`);
      cases.push({ id, language, dir, meta, expectations });
    }
  }
  return cases;
}

/** Run one case through the checker. */
function measureCase(c) {
  const checks = [];
  runLanguageChecks(c.language, c.dir, { addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } });
  const findings = checks.filter((k) => k.passed === false && k.file)
    .map((k) => ({ file: k.file, line: k.line, rule: k.name.split(':')[1], severity: k.severity }));
  const key = (x) => `${x.file}:${x.line}:${x.rule}`;
  const expected = new Set(c.expectations.map(key));
  const fired = new Set(findings.map(key));
  return {
    expectations: c.expectations.map((e) => ({ ...e, caught: fired.has(key(e)) })),
    falsePositives: findings.filter((f) => !expected.has(key(f))),
  };
}

/** Per-language totals and the named misses, from measured cases. Deterministic order. */
function summarise(cases, measured) {
  return MEASURED_LANGUAGES.map((language) => {
    const rows = cases.map((c, i) => ({ c, m: measured[i] })).filter(({ c }) => c.language === language);
    const caseRows = rows.map(({ c, m }) => ({
      id: c.id,
      title: c.meta.title,
      source: c.meta.source,
      cwe: c.meta.cwe || null,
      quietIdiom: c.meta.quietIdiom,
      lineRuleLimit: c.meta.lineRuleLimit || null,
      expected: m.expectations.length,
      caught: m.expectations.filter((e) => e.caught).length,
      missedRules: m.expectations.filter((e) => !e.caught).map((e) => e.rule),
      falsePositives: m.falsePositives.map((f) => `${f.rule} ${f.file}:${f.line}`),
      quietClean: !m.falsePositives.some((f) => c.meta.quiet.includes(f.file)),
    }));
    const sum = (f) => caseRows.reduce((n, r) => n + f(r), 0);
    return {
      language,
      displayName: LANGUAGE_SPECS[language].displayName,
      cases: caseRows.length,
      expected: sum((r) => r.expected),
      caught: sum((r) => r.caught),
      falsePositives: sum((r) => r.falsePositives.length),
      quietCases: caseRows.length,
      quietCasesClean: sum((r) => (r.quietClean ? 1 : 0)),
      caseRows,
    };
  });
}

/** Load, run and summarise the whole corpus. */
function measureLanguageRecall(corpusDir = CORPUS_DIR) {
  const cases = loadCases(corpusDir);
  return summarise(cases, cases.map(measureCase));
}

/**
 * Floors (minCaught) only rise and ceilings (maxFalsePositives) only fall.
 * Every measured language must have both; returns the problems, [] = held.
 */
function checkFloors(languages, floors) {
  const problems = [];
  for (const l of languages) {
    const f = floors && floors[l.language];
    if (!f || !Number.isInteger(f.minCaught) || !Number.isInteger(f.maxFalsePositives)) {
      problems.push(`${l.language}: no minCaught / maxFalsePositives in the floors file`);
      continue;
    }
    if (l.caught < f.minCaught) problems.push(`${l.language}: caught ${l.caught} of ${l.expected}, below the floor of ${f.minCaught}`);
    if (l.falsePositives > f.maxFalsePositives) problems.push(`${l.language}: ${l.falsePositives} false positive(s), above the ceiling of ${f.maxFalsePositives}`);
  }
  return problems;
}

/** The floors after this run: never lowered, never loosened. */
function ratchetFloors(languages, floors) {
  const next = { ...floors };
  for (const l of languages) {
    const f = floors[l.language] || { minCaught: 0, maxFalsePositives: l.falsePositives };
    next[l.language] = {
      minCaught: Math.max(f.minCaught, l.caught),
      maxFalsePositives: Math.min(f.maxFalsePositives, l.falsePositives),
    };
  }
  return next;
}

module.exports = {
  MEASURED_LANGUAGES,
  CORPUS_DIR,
  parseExpectations,
  validateCaseMeta,
  loadCases,
  measureCase,
  summarise,
  measureLanguageRecall,
  checkFloors,
  ratchetFloors,
};
