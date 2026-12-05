'use strict';
/**
 * RealVuln scoring (ADR-034 section 2, tier 1). Pure: no network, no scan, no
 * clock. The ground truth is the RealVuln Benchmark's (Kolega, Apache-2.0,
 * https://github.com/kolega-ai/Real-Vuln-Benchmark); the matching rule is its
 * published one: a finding matches a labelled entry when the file is the same,
 * one of the entry's acceptable CWEs is the finding's CWE, and the line is
 * within [start - 10, end + 10] (or +-10 of start when there is no end). We
 * implement its `greedy-v1` assignment (one finding consumes one entry, an
 * entry that is a real vulnerability is preferred over a co-located trap) and
 * not its `maximum-v2` optimiser, so a tie can score slightly differently
 * from the upstream scorer; the number is a GateTest measurement, not a
 * leaderboard entry.
 *
 * What is ours: which CWEs a GateTest rule answers. That is the one
 * definition in reliability-corpus/answer-keys/map.json (Doctrine 4), read
 * through buildEntries/cweScope of answer-key-scoring. A rule is judged only
 * over entries whose CWEs it answers; a CWE with entries and no rule is
 * reported `not checked`, never a zero-recall pass (Doctrine 1).
 */

const S = require('./answer-key-scoring');
const { computeStanding } = require('../../src/core/rule-standing');

const LINE_TOLERANCE = 10;
const round4 = (n) => (n === null || n === undefined ? null : Math.round(n * 10000) / 10000);
const ratio = (a, b) => (b > 0 ? a / b : null);
const cweId = (c) => String(c).replace(/^CWE-/i, '');
const lowerBound = (good, bad) => (good + bad > 0 ? computeStanding({ rule: 'realvuln', tp: good, fp: bad }).lowerBound : null);

/** Is `line` inside [start - 10, end + 10]? A missing line or start is "cannot compare", which upstream does not penalise. */
function lineWithin(line, start, end) {
  if (!Number.isInteger(line) || !Number.isInteger(start)) return true;
  return line >= start - LINE_TOLERANCE && line <= (Number.isInteger(end) ? end : start) + LINE_TOLERANCE;
}

/**
 * One repository's ground-truth file as entries.
 * @returns {{repoId:string, language:string, url:string, sha:string, entries:object[], malformed:number}}
 */
function parseGroundTruth(gt) {
  const entries = [];
  let malformed = 0;
  for (const e of (gt && gt.findings) || []) {
    const cwes = (e.acceptable_cwes && e.acceptable_cwes.length ? e.acceptable_cwes : [e.primary_cwe]).filter(Boolean).map(cweId);
    if (!e.id || !e.file || !cwes.length || typeof e.is_vulnerable !== 'boolean') { malformed += 1; continue; }
    const where = (file, loc) => ({ file: S.normPath(file), start: loc && loc.start_line, end: loc && loc.end_line });
    entries.push({
      id: e.id, cwe: cweId(e.primary_cwe || cwes[0]), cwes: new Set(cwes), vulnerable: e.is_vulnerable,
      scored: e.scoring !== 'non_scoring',
      places: [where(e.file, e.location), ...(e.acceptable_locations || []).map((l) => where(l.file || e.file, l))],
    });
  }
  return { repoId: gt.repo_id, language: gt.language, url: gt.repo_url, sha: gt.commit_sha, entries, malformed };
}

const hits = (finding, entry) => entry.places.some((p) => p.file === finding.file && lineWithin(finding.line, p.start, p.end));

/** Does `finding` (file, line, cwes:Set) match this labelled entry? */
function matches(finding, entry) {
  return [...finding.cwes].some((c) => entry.cwes.has(c)) && hits(finding, entry);
}

/**
 * The CWEs ONE finding answers: the rule's scope narrowed by map.cweKinds, the one definition of which kind of a
 * rule's finding answers a CWE (`cweKinds[cwe][entry]` is a case-insensitive pattern over the finding's kind, its
 * own pattern type or message). A CWE with no pattern for the entry is answered by every finding of the rule. A
 * finding with no kind answers no narrowed CWE: it is not read as the specific class.
 */
function findingCwes(map, entry, scope, kind) {
  const out = new Set();
  for (const c of scope) {
    const pattern = ((map.cweKinds || {})[c] || {})[entry];
    if (pattern === undefined || (kind && new RegExp(pattern, 'i').test(kind))) out.add(c);
  }
  return out;
}

/**
 * One rule's findings against one repository's entries. Findings are taken in
 * (file, line) order so the assignment is deterministic.
 * @returns {{tp:Set<string>, trap:Set<string>, fp:object[], withheld:number}}
 */
function matchRule(findings, entries, cwes) {
  const scored = entries.filter((e) => e.scored);
  const nonScoring = entries.filter((e) => !e.scored);
  const out = { tp: new Set(), trap: new Set(), fp: [], withheld: 0 };
  const taken = new Set();
  const ordered = [...findings].sort((a, b) => a.file.localeCompare(b.file) || (a.line || 0) - (b.line || 0));
  for (const f of ordered) {
    const probe = { file: S.normPath(f.file), line: f.line, cwes: f.cwes || cwes };
    const open = scored.filter((e) => !taken.has(e.id) && matches(probe, e));
    const best = open.find((e) => e.vulnerable) || open[0];
    if (best) {
      taken.add(best.id);
      (best.vulnerable ? out.tp : out.trap).add(best.id);
    } else if (Number.isInteger(f.line) && nonScoring.some((e) => hits(probe, e))) out.withheld += 1;
    else out.fp.push({ file: probe.file, line: f.line });
  }
  return out;
}

/**
 * Score a list of repositories.
 * @param {Array<{gt:object, findings:Array<{file:string,line:number|null,rule:string}>}>} repos
 * @param {object} map parsed map.json
 * @param {(language:string)=>string[]} prefixesFor rule families that apply to a language
 */
function scoreRepos(repos, map, prefixesFor) {
  const rules = new Map();
  const cweRows = new Map();
  const row = (cwe) => {
    if (!cweRows.has(cwe)) cweRows.set(cwe, { cwe, items: 0, found: 0, traps: 0, trapHits: 0 });
    return cweRows.get(cwe);
  };
  for (const r of repos) {
    const parsed = parseGroundTruth(r.gt);
    const entries = S.buildEntries(map, prefixesFor(parsed.language));
    const byRule = new Map();
    for (const f of r.findings) {
      const key = [...entries.keys()].find((e) => S.entryMatches(e, f.rule));
      if (key === undefined) continue; // a rule this key does not score
      if (!byRule.has(key)) byRule.set(key, []);
      byRule.get(key).push({ ...f, cwes: findingCwes(map, key, entries.get(key), f.kind) });
    }
    const found = new Set();
    for (const [rule, scope] of entries) {
      const m = matchRule(byRule.get(rule) || [], parsed.entries, scope);
      const inScope = parsed.entries.filter((e) => e.scored && [...e.cwes].some((c) => scope.has(c)));
      const acc = rules.get(rule) || { rule, cwes: [...scope].sort(), tp: 0, fp: 0, fn: 0, tn: 0, withheld: 0, fpExamples: [] };
      acc.tp += m.tp.size; acc.withheld += m.withheld;
      acc.fp += m.fp.length + m.trap.size;
      acc.fn += inScope.filter((e) => e.vulnerable && !m.tp.has(e.id)).length;
      acc.tn += inScope.filter((e) => !e.vulnerable && !m.trap.has(e.id)).length;
      for (const x of m.fp) if (acc.fpExamples.length < 5) acc.fpExamples.push(`${parsed.repoId}:${x.file}:${x.line}`);
      if (acc.tp + acc.fp + acc.fn + acc.tn > 0 || (byRule.get(rule) || []).length) rules.set(rule, acc);
      for (const id of m.tp) found.add(id);
    }
    for (const e of parsed.entries.filter((x) => x.scored)) {
      const c = row(e.cwe);
      if (e.vulnerable) { c.items += 1; if (found.has(e.id)) c.found += 1; } else c.traps += 1;
    }
  }
  return finishAll(rules, cweRows, map);
}

function finishAll(rules, cweRows, map) {
  const mapped = new Set(Object.keys(map.cweRules || {}).flatMap((c) => [...S.cweScope(c, map.cweParents)]));
  const cwes = [...cweRows.values()].sort((a, b) => b.items - a.items || Number(a.cwe) - Number(b.cwe)).map((c) => (mapped.has(c.cwe)
    ? { cwe: c.cwe, name: (map.cweNames || {})[c.cwe] || null, status: 'scored', items: c.items, tp: c.found, fn: c.items - c.found, recall: round4(ratio(c.found, c.items)) }
    : { cwe: c.cwe, name: (map.cweNames || {})[c.cwe] || null, status: 'not checked', reason: `no GateTest rule maps to CWE-${c.cwe}`, items: c.items, tp: 0, fn: 0, recall: null }));
  const ruleRows = [...rules.values()].sort((a, b) => a.rule.localeCompare(b.rule)).map((r) => ({
    ...r, precision: round4(ratio(r.tp, r.tp + r.fp)), recall: round4(ratio(r.tp, r.tp + r.fn)),
    precisionLowerBound: round4(lowerBound(r.tp, r.fp)),
  }));
  const scored = cwes.filter((c) => c.status === 'scored');
  const tp = scored.reduce((n, c) => n + c.tp, 0);
  const fn = scored.reduce((n, c) => n + c.fn, 0);
  const notChecked = cwes.filter((c) => c.status !== 'scored');
  return {
    rules: ruleRows, cwes,
    totals: {
      tp, fn, recall: round4(ratio(tp, tp + fn)),
      fp: ruleRows.reduce((n, r) => n + r.fp, 0),
      notCheckedCwes: notChecked.length, notCheckedVulnerable: notChecked.reduce((n, c) => n + c.items, 0),
    },
  };
}

module.exports = { findingCwes, LINE_TOLERANCE, lineWithin, parseGroundTruth, matches, matchRule, scoreRepos };
