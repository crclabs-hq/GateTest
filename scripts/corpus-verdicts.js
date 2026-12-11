'use strict';
/**
 * Corpus verdicts — the itemised precision gate (GT-F.11; rebuilt from the
 * unreviewed 2026-10-21 snapshot on the current gate).
 *
 * A per-repo count ceiling says HOW MANY blocking findings a repo has, never
 * WHICH. On b10bfd77 a reviewer read 40 of 155 blocking findings and 26 were
 * false positives, all hiding under ceilings: a new false positive could
 * replace a fixed one with the count unchanged, and a detection the engine
 * lost was invisible while anything else fired.
 *
 * `reliability-corpus/verdicts.json` lists blocking findings one by one,
 * judged "real", "false-positive" or "environment" (depends on the machine
 * that scanned, not on the code). For a repo with a coverage record the gate
 * compares the run to the list and FAILS on any difference:
 *
 *   (a) a blocking finding with no verdict           - new, needs triage
 *   (b) a "real" entry no longer found               - a detection was lost
 *   (c) a "false-positive" entry no longer found     - fixed; delete the entry
 *
 * A judged false positive therefore stays counted (and printed) as a false
 * positive on every run until the engine stops reporting it.
 *
 * A repo with NO coverage record is not judged here: it is printed as
 * "verdicts: not covered" with its count of unjudged blocking findings, and
 * its ceiling still gates. `--require-verdicts` turns that into a failure.
 * Never a silent pass.
 *
 * ONE DEFINITION each (docs/DOCTRINE.md section 4): "is it blocking / not rule
 * evidence" stays in scripts/real-world-precision.js (the caller filters);
 * "which finding" is src/core/baseline.js `fingerprint` over the rule
 * identity of src/core/rule-identity.js (line stripped, so an unrelated edit
 * above a finding does not orphan its verdict).
 *
 * Pure functions plus `loadVerdicts`; tested in tests/corpus-verdicts.test.js.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VERDICTS = path.join(ROOT, 'reliability-corpus', 'verdicts.json');
const { fingerprint } = require(path.join(ROOT, 'src', 'core', 'baseline'));
const {
  STATUS: VERDICT_GATE_STATUS,
  VALID_VERDICTS,
  DEFAULT_TARGET_REPOS,
  evaluateCorpusVerdictCoverage,
  resolveRequireVerdictsMode,
  loadAndEvaluateCorpusVerdicts,
} = require(path.join(ROOT, 'src', 'core', 'corpus-verdicts-gate'));

const VERDICT_KINDS = VALID_VERDICTS;

/** The identity of a finding (`{module, rule, file}` as findingsFromReport shapes it). */
function identityOf(f) {
  return fingerprint(f.module, f.rule, f.file);
}

const byLine = (a, b) => (a.line ?? Infinity) - (b.line ?? Infinity);

/**
 * Pair findings with entries that share an identity: exact line first, then
 * in line order, so a uniform line shift still pairs one-to-one.
 * @returns {{matched: Array<{found:object, entry:object}>, unlisted: object[], missing: object[]}}
 */
function matchVerdicts(found, entries) {
  const groups = new Map();
  const group = (fp) => {
    if (!groups.has(fp)) groups.set(fp, { found: [], entries: [] });
    return groups.get(fp);
  };
  for (const f of found) group(identityOf(f)).found.push(f);
  for (const e of entries) group(e.fingerprint).entries.push(e);
  const matched = [];
  const unlisted = [];
  const missing = [];
  for (const g of groups.values()) {
    const fnd = [...g.found].sort(byLine);
    const es = [...g.entries].sort(byLine);
    for (const f of [...fnd]) {
      const at = es.findIndex((e) => e.line === f.line);
      if (at < 0) continue;
      matched.push({ found: f, entry: es.splice(at, 1)[0] });
      fnd.splice(fnd.indexOf(f), 1);
    }
    while (fnd.length && es.length) matched.push({ found: fnd.shift(), entry: es.shift() });
    unlisted.push(...fnd);
    missing.push(...es);
  }
  return { matched, unlisted, missing };
}

const at = (x) => `${x.module} ${x.rule}${x.file ? ` ${x.file}${x.line ? `:${x.line}` : ''}` : ''}`;

/**
 * Judge one repo against its entries.
 * @param {{name:string, found:object[], entries:object[]}} input `found`: the
 *   repo's blocking RULE findings (live/environment evidence already removed)
 * @returns {{counts:{real:number, falsePositive:number, environment:number, unlisted:number},
 *   unlisted:object[], lost:object[], fixed:object[], failures:string[]}}
 */
function judgeVerdicts({ name, found, entries }) {
  const { matched, unlisted, missing } = matchVerdicts(found, entries);
  const count = (kind) => matched.filter((m) => m.entry.verdict === kind).length;
  const counts = {
    real: count('real'), falsePositive: count('false-positive'),
    environment: count('environment'), unlisted: unlisted.length,
  };
  const lost = missing.filter((e) => e.verdict === 'real');
  const fixed = missing.filter((e) => e.verdict === 'false-positive');
  const failures = [];
  if (unlisted.length) {
    failures.push(`${name}: ${unlisted.length} blocking finding(s) with no verdict in reliability-corpus/verdicts.json - new, needs triage: ${unlisted.map(at).join('; ')}`);
  }
  if (lost.length) {
    failures.push(`${name}: ${lost.length} finding(s) judged real are no longer detected - a detection was lost: ${lost.map(at).join('; ')}`);
  }
  if (fixed.length) {
    failures.push(`${name}: ${fixed.length} known false positive(s) no longer reported - fixed; remove the entry from verdicts.json and lower the ceiling: ${fixed.map(at).join('; ')}`);
  }
  return { counts, unlisted, lost, fixed, failures };
}

/** "N real · M known false-positive · K unjudged": derived, never typed. */
function summaryLine({ counts }) {
  const env = counts.environment ? ` · ${counts.environment} environment-dependent` : '';
  return `${counts.real} real · ${counts.falsePositive} known false-positive · ${counts.unlisted} unjudged${env}`;
}

/**
 * Judge a repo the way the gate does, covered or not.
 * @returns {{covered:boolean, failures:string[], line:string, judged:object|null}}
 */
function judgeForGate({ repo, found, doc, requireVerdicts = false }) {
  const cover = doc && doc.repos && doc.repos[repo.name];
  if (!cover) {
    const line = `verdicts: not covered - ${found.length} blocking finding(s) unjudged (ceiling gates)`;
    const failures = requireVerdicts
      ? [`${repo.name}: no verdict coverage in reliability-corpus/verdicts.json (--require-verdicts) - ${found.length} blocking finding(s) unjudged`]
      : [];
    return { covered: false, failures, line, judged: null };
  }
  const failures = [];
  if (cover.sha !== repo.sha) {
    failures.push(`${repo.name}: verdicts were judged at ${String(cover.sha).slice(0, 8)}, the corpus now pins ${String(repo.sha).slice(0, 8)} - re-triage`);
  }
  const entries = doc.verdicts.filter((v) => v.repo === repo.name);
  const judged = judgeVerdicts({ name: repo.name, found, entries });
  return { covered: true, failures: failures.concat(judged.failures), line: `verdicts: ${summaryLine(judged)}`, judged };
}

/** Paste-ready entries for findings with no verdict; `verdict` is null on purpose. */
function triageEntries(repoName, unlisted, today = new Date().toISOString().slice(0, 10)) {
  return unlisted.map((f) => ({
    repo: repoName, module: f.module, rule: f.rule, file: f.file, line: f.line,
    fingerprint: identityOf(f), verdict: null, reason: 'TODO', checkedOn: today,
  }));
}

function loadVerdicts(file = VERDICTS) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Schema problems in a verdicts document; empty when sound. */
function validateVerdicts(doc, manifest) {
  if (!doc || !Array.isArray(doc.verdicts) || !doc.repos || typeof doc.repos !== 'object') {
    return ['verdicts.json must have `repos` and `verdicts`'];
  }
  const errs = [];
  const known = new Set(manifest.repos.map((r) => r.name));
  for (const name of Object.keys(doc.repos)) if (!known.has(name)) errs.push(`repos.${name}: not in real-world.json`);
  const seen = new Set();
  doc.verdicts.forEach((v, i) => {
    const id = `verdicts[${i}] (${v.repo} ${v.rule} ${v.file || ''}:${v.line || ''})`;
    for (const key of ['repo', 'module', 'rule', 'fingerprint', 'verdict', 'reason', 'checkedOn']) {
      if (typeof v[key] !== 'string' || !v[key].trim()) errs.push(`${id}: missing ${key}`);
    }
    if (!known.has(v.repo)) errs.push(`${id}: repo is not in real-world.json`);
    else if (!doc.repos[v.repo]) errs.push(`${id}: repo has entries but no coverage record in \`repos\``);
    if (!VERDICT_KINDS.includes(v.verdict)) errs.push(`${id}: verdict must be one of ${VERDICT_KINDS.join(', ')}`);
    if (v.verdict === 'false-positive' && !(typeof v.fixRef === 'string' && v.fixRef.trim())) errs.push(`${id}: a false positive needs a fixRef`);
    if (typeof v.reason === 'string' && /^TODO\b/.test(v.reason)) errs.push(`${id}: reason is still a TODO`);
    if (typeof v.checkedOn === 'string' && Number.isNaN(Date.parse(v.checkedOn))) errs.push(`${id}: checkedOn is not a date`);
    const key = `${v.repo}|${v.fingerprint}|${v.line ?? ''}`;
    if (seen.has(key)) errs.push(`${id}: duplicate entry`);
    seen.add(key);
  });
  return errs;
}

/**
 * Evaluate manifest-wide verdict coverage and resolve effective `--require-verdicts`
 * mode (GT-S.14): flips on automatically once all 20/20 repos are honestly judged,
 * stays explicitly NOT CHECKED below 20/20 without the flag, and fails closed on
 * conflicting `--require-verdicts` / `--no-require-verdicts` flags.
 */
function evaluateCoverageForGate(manifest, doc, cliArgs = [], options = {}) {
  const coverage = evaluateCorpusVerdictCoverage(manifest, doc, options);
  const mode = resolveRequireVerdictsMode(cliArgs, coverage);
  return { coverage, mode };
}

/** Load manifest + verdicts from disk and evaluate GT-S.14 coverage honestly. */
function loadCorpusVerdictCoverage(corpusDir = path.dirname(VERDICTS), options = {}) {
  return loadAndEvaluateCorpusVerdicts(corpusDir, options);
}

/** CLI runner for `node scripts/corpus-verdicts.js` with `--require-verdicts` ON by default. */
function runCorpusVerdictsCli(argv = process.argv.slice(2)) {
  const opts = { corpusDir: path.dirname(VERDICTS), requireVerdicts: false, noRequireVerdicts: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--corpus-dir' && argv[i + 1]) opts.corpusDir = path.resolve(argv[++i]);
    else if (a.startsWith('--corpus-dir=')) opts.corpusDir = path.resolve(a.slice(13));
    else if (a === '--require-verdicts') opts.requireVerdicts = true;
    else if (a === '--no-require-verdicts') opts.noRequireVerdicts = true;
    else if (a === '--json') opts.json = true;
    else return { exitCode: 2, error: `Unknown option: ${a}` };
  }
  const cliArgs = [];
  if (opts.requireVerdicts) cliArgs.push('--require-verdicts');
  if (opts.noRequireVerdicts) cliArgs.push('--no-require-verdicts');
  if (opts.requireVerdicts && opts.noRequireVerdicts) {
    const mode = resolveRequireVerdictsMode(cliArgs, null);
    return { exitCode: 2, coverage: null, mode, error: mode.reason };
  }
  const coverage = loadCorpusVerdictCoverage(opts.corpusDir);
  const baseMode = resolveRequireVerdictsMode(cliArgs, coverage);
  const enforcedSource = opts.requireVerdicts ? 'cli-flag' : 'default-on';
  let mode;
  if (opts.noRequireVerdicts) {
    mode = baseMode;
  } else if (coverage.status === VERDICT_GATE_STATUS.NOT_CHECKED) {
    mode = { ...baseMode, enabled: true, source: enforcedSource, status: VERDICT_GATE_STATUS.NOT_CHECKED };
  } else if (coverage.status === VERDICT_GATE_STATUS.PASSED) {
    mode = baseMode.enabled
      ? baseMode
      : {
        ...baseMode,
        enabled: true,
        source: enforcedSource,
        status: VERDICT_GATE_STATUS.PASSED,
        reason: 'all corpus repos have verified verdicts under --require-verdicts (default ON)',
      };
  } else {
    mode = baseMode.enabled
      ? baseMode
      : {
        ...baseMode,
        enabled: true,
        source: enforcedSource,
        status: VERDICT_GATE_STATUS.BLOCKED,
        reason: `enforced --require-verdicts (default ON) refuses silent bypass: ${coverage.missingRepos.length} unjudged repo(s), ${coverage.invalidVerdicts.length} invalid verdict(s)`,
      };
  }
  let exitCode = 0;
  if (mode.status === VERDICT_GATE_STATUS.BLOCKED) exitCode = 1;
  else if (mode.status === VERDICT_GATE_STATUS.NOT_CHECKED && mode.enabled) exitCode = 2;
  return { exitCode, coverage, mode, json: opts.json };
}

if (require.main === module) {
  const res = runCorpusVerdictsCli(process.argv.slice(2));
  if (res.error) {
    console.error(res.error);
    process.exit(res.exitCode);
  }
  if (res.json) {
    console.log(JSON.stringify({ coverage: res.coverage, mode: res.mode }, null, 2));
  } else {
    const c = res.coverage;
    console.log(`Corpus verdict coverage: ${c.judgedCount}/${c.totalCount} (${res.mode.status}; --require-verdicts ${res.mode.enabled ? 'ON' : 'OFF'} via ${res.mode.source})`);
    if (c.missingRepos.length) console.log(`  missing repos: ${c.missingRepos.join(', ')}`);
    if (c.invalidVerdicts.length) console.log(`  invalid verdicts: ${c.invalidVerdicts.length}`);
    if (res.exitCode !== 0) console.error(`  reason: ${res.mode.reason}`);
  }
  process.exit(res.exitCode);
}

module.exports = {
  VERDICTS, VERDICT_KINDS, VERDICT_GATE_STATUS, DEFAULT_TARGET_REPOS,
  identityOf, matchVerdicts, judgeVerdicts, judgeForGate,
  summaryLine, triageEntries, loadVerdicts, validateVerdicts,
  evaluateCorpusVerdictCoverage, resolveRequireVerdictsMode, loadAndEvaluateCorpusVerdicts,
  evaluateCoverageForGate, loadCorpusVerdictCoverage, runCorpusVerdictsCli,
};
