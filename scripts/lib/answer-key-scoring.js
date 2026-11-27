'use strict';
/**
 * The scoring maths of the labelled answer-key scorer (ADR-034 stage 1).
 * Pure: no network, no scan, no clock. `scripts/answer-key-precision.js`
 * fetches the datasets and runs the engine; this file turns "these items are
 * labelled, these findings fired" into per-rule and per-CWE numbers.
 *
 * The mapping (CWE -> GateTest rules) is reliability-corpus/answer-keys/map.json,
 * its one home (Doctrine 4); the lower bound is computeStanding in src/core/rule-standing.js
 * (the same bound that decides whether a rule may block).
 *
 * An ITEM is one labelled file: { id, file, cwe, vulnerable }. A FINDING is one
 * failed check the engine raised: { file, rule }. The honest cases:
 *   - a rule scores only over items whose CWE it is mapped to (or a descendant
 *     of that CWE), so it is never blamed for a label that was not about it;
 *   - a finding of some other rule on a labelled file is `unlabelled`, counted
 *     and shown, never a TP and never an FP;
 *   - a CWE with items and no mapped rule is `not checked`, never a quiet zero.
 */

const { computeStanding } = require('../../src/core/rule-standing');

const round4 = (n) => (n === null || n === undefined ? null : Math.round(n * 10000) / 10000);
const ratio = (a, b) => (b > 0 ? a / b : null);
const EXAMPLE_CAP = 5;

/** 95% lower bound of `good` successes against `bad` failures; null when there are none of either. */
const lowerBound = (good, bad) => (good + bad > 0 ? computeStanding({ rule: 'answer-key', tp: good, fp: bad }).lowerBound : null);

/** `a/b\c` -> `a/b/c`, leading `./` dropped: the one spelling a path is compared in. */
function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Does `entry` (an exact rule id, or a prefix ending in `*`) match `rule`? */
function entryMatches(entry, rule) {
  return entry.endsWith('*') ? rule.startsWith(entry.slice(0, -1)) : entry === rule;
}

/** Every CWE `cwe` stands for: itself and every descendant (cweParents is child -> parent). */
function cweScope(cwe, parents) {
  const out = new Set([String(cwe)]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [child, parent] of Object.entries(parents || {})) {
      if (out.has(String(parent)) && !out.has(child)) { out.add(child); grew = true; }
    }
  }
  return out;
}

/** The scored entries: entry -> the set of CWEs (with descendants) whose items it is judged over. */
function buildEntries(map, rulePrefixes) {
  const entries = new Map();
  // A rule for a language the key does not contain (python:eval on a TypeScript
  // key) has nothing to find there: scoring it would count every vulnerable
  // item as its miss. `rulePrefixes` (datasets.json ruleScope) says which rule
  // families can apply to this key; absent means all.
  const applies = (entry) => !rulePrefixes || rulePrefixes.some((p) => entry.startsWith(p));
  for (const [cwe, list] of Object.entries(map.cweRules || {})) {
    for (const entry of list) {
      if (!applies(entry)) continue;
      if (!entries.has(entry)) entries.set(entry, new Set());
      for (const c of cweScope(cwe, map.cweParents)) entries.get(entry).add(c);
    }
  }
  return entries;
}

/** The finding index: normalised file -> Set of rule ids that fired there. */
function indexFindings(findings) {
  const byFile = new Map();
  for (const f of findings || []) {
    if (!f || !f.file || !f.rule) continue;
    const file = normPath(f.file);
    if (!byFile.has(file)) byFile.set(file, new Set());
    byFile.get(file).add(String(f.rule));
  }
  return byFile;
}

function newCounts() {
  return { tp: 0, fp: 0, fn: 0, tn: 0, examples: { fp: [], fn: [] } };
}

function finish(c, extra) {
  const precision = ratio(c.tp, c.tp + c.fp);
  const recall = ratio(c.tp, c.tp + c.fn);
  return {
    ...extra,
    tp: c.tp, fp: c.fp, fn: c.fn, tn: c.tn,
    precision: round4(precision),
    recall: round4(recall),
    // The bound that decides whether a rule may block (rule-standing.js):
    // null when the rule never fired (no precision to bound), never 0.
    precisionLowerBound: round4(lowerBound(c.tp, c.fp)),
    recallLowerBound: round4(lowerBound(c.tp, c.fn)),
    examples: c.examples,
  };
}

function note(c, kind, file) {
  c[kind === 'fp' ? 'fp' : 'fn'] += 1;
  if (c.examples[kind].length < EXAMPLE_CAP) c.examples[kind].push(file);
}

/** Score one entry over the items in its scope. */
function scoreEntry(entry, scope, items, byFile) {
  const c = newCounts();
  for (const item of items) {
    if (!scope.has(String(item.cwe))) continue;
    const fired = [...(byFile.get(normPath(item.file)) || [])].some((r) => entryMatches(entry, r));
    if (item.vulnerable && fired) c.tp += 1;
    else if (item.vulnerable) note(c, 'fn', item.file);
    else if (fired) note(c, 'fp', item.file);
    else c.tn += 1;
  }
  return c;
}

/** CWE level: did ANY mapped rule flag the item? One answer per CWE, however many rules map to it. */
function scoreCwe(cwe, items, entries, map, byFile) {
  const scope = cweScope(cwe, map.cweParents);
  const own = items.filter((i) => scope.has(String(i.cwe)));
  const mapped = [...entries].filter(([, s]) => s.has(String(cwe))).map(([e]) => e);
  const base = {
    cwe: String(cwe), name: (map.cweNames || {})[cwe] || null,
    items: own.length, vulnerableItems: own.filter((i) => i.vulnerable).length,
    mappedRules: mapped,
  };
  if (!own.length) return null;
  if (!mapped.length) {
    return { ...base, status: 'not checked', reason: `no GateTest rule maps to CWE-${cwe}`, tp: 0, fp: 0, fn: 0, tn: 0 };
  }
  const c = newCounts();
  for (const item of own) {
    const rules = [...(byFile.get(normPath(item.file)) || [])];
    const fired = mapped.some((e) => rules.some((r) => entryMatches(e, r)));
    if (item.vulnerable && fired) c.tp += 1;
    else if (item.vulnerable) note(c, 'fn', item.file);
    else if (fired) note(c, 'fp', item.file);
    else c.tn += 1;
  }
  return finish(c, { ...base, status: 'scored' });
}

/** Findings on labelled files by rules that are not mapped to that item's CWE, per rule. */
function countUnlabelled(items, entries, byFile) {
  const out = {};
  for (const item of items) {
    for (const rule of byFile.get(normPath(item.file)) || []) {
      const scored = [...entries].some(([e, s]) => s.has(String(item.cwe)) && entryMatches(e, rule));
      if (!scored) out[rule] = (out[rule] || 0) + 1;
    }
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

/**
 * @param {Array<{id:string,file:string,cwe:string,vulnerable:boolean}>} items
 * @param {Array<{file:string,rule:string}>} findings
 * @param {object} map the parsed map.json
 * @param {string[]} [rulePrefixes] rule families that apply to this key (datasets.json ruleScope)
 */
function scoreDataset(items, findings, map, rulePrefixes) {
  const byFile = indexFindings(findings);
  const entries = buildEntries(map, rulePrefixes);
  const rules = [];
  for (const [entry, scope] of entries) {
    const c = scoreEntry(entry, scope, items, byFile);
    if (c.tp + c.fp + c.fn + c.tn === 0) continue; // this key has no item for the rule's CWEs
    rules.push(finish(c, { rule: entry, cwes: [...scope].sort() }));
  }
  rules.sort((a, b) => a.rule.localeCompare(b.rule));
  const cweIds = [...new Set(items.map((i) => String(i.cwe)))].sort((a, b) => Number(a) - Number(b));
  const cwes = [];
  for (const cwe of cweIds) {
    // A descendant is reported under its own id, not folded into its parent.
    const own = items.filter((i) => String(i.cwe) === cwe);
    const row = scoreCwe(cwe, own, entries, map, byFile);
    if (row) cwes.push(row);
  }
  return { rules, cwes, unlabelled: countUnlabelled(items, entries, byFile) };
}

/** The sum of a dataset's CWE rows that were scored, plus what could not be scored. */
function totals(cwes) {
  const t = { scored: newCounts(), notCheckedItems: 0, notCheckedVulnerable: 0 };
  for (const row of cwes) {
    if (row.status !== 'scored') {
      t.notCheckedItems += row.items;
      t.notCheckedVulnerable += row.vulnerableItems;
      continue;
    }
    t.scored.tp += row.tp; t.scored.fp += row.fp; t.scored.fn += row.fn; t.scored.tn += row.tn;
  }
  const s = t.scored;
  return {
    tp: s.tp, fp: s.fp, fn: s.fn, tn: s.tn,
    precision: round4(ratio(s.tp, s.tp + s.fp)),
    recall: round4(ratio(s.tp, s.tp + s.fn)),
    notCheckedItems: t.notCheckedItems,
    notCheckedVulnerable: t.notCheckedVulnerable,
  };
}

/** Parse the OWASP Benchmark `expectedresults-*.csv` text into items. `# ...` is a comment line. */
function parseBenchmarkCsv(text, { testDir, extension }) {
  const items = [];
  const bad = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [name, category, real, cwe] = line.split(',').map((s) => s.trim());
    if (!name || !category || !/^(true|false)$/i.test(real || '') || !/^\d+$/.test(cwe || '')) { bad.push(line); continue; }
    items.push({ id: name, file: normPath(`${testDir}/${name}${extension}`), category, cwe, vulnerable: /^true$/i.test(real) });
  }
  return { items, bad };
}

/**
 * Items from a list of Juice Shop codefix file names. `X_N_correct.ts` is the
 * fix (safe); `X_N.ts` is a plausible-but-wrong fix the project documents as
 * still vulnerable. A challenge with no CWE assignment is excluded and counted.
 */
function juiceShopItems(fileNames, challengeCwe, { testDir }) {
  const items = [];
  const excluded = {};
  for (const name of fileNames) {
    const m = /^([A-Za-z0-9]+Challenge)_(\d+)(_correct)?\.ts$/.exec(name);
    if (!m) continue;
    const cwe = challengeCwe[m[1]];
    if (!cwe) { excluded[m[1]] = (excluded[m[1]] || 0) + 1; continue; }
    items.push({ id: name.replace(/\.ts$/, ''), file: normPath(`${testDir === '.' ? '' : `${testDir}/`}${name}`), cwe, vulnerable: !m[3] });
  }
  return { items, excluded };
}

/** Rewrite item files relative to the scan root, so findings and items share one spelling. */
function relativeTo(items, root) {
  const prefix = root && root !== '.' ? `${normPath(root).replace(/\/$/, '')}/` : '';
  return items.map((i) => ({ ...i, file: prefix && i.file.startsWith(prefix) ? i.file.slice(prefix.length) : i.file }));
}

/** Check the three controls of a dataset against its findings; returns [{kind,file,rule,ok}]. */
function checkControls(controls, findings) {
  const byFile = indexFindings(findings);
  const fired = (c) => [...(byFile.get(normPath(c.file)) || [])].some((r) => entryMatches(c.rule, r));
  const out = [];
  for (const c of (controls && controls.reach) || []) out.push({ kind: 'reach', file: c.file, rule: c.rule, ok: fired(c) });
  for (const c of (controls && controls.positive) || []) out.push({ kind: 'positive', file: c.file, rule: c.rule, ok: fired(c) });
  for (const c of (controls && controls.quiet) || []) out.push({ kind: 'quiet', file: c.file, rule: c.rule, ok: !fired(c) });
  return out;
}

module.exports = {
  normPath, entryMatches, cweScope, buildEntries, indexFindings,
  scoreDataset, totals, parseBenchmarkCsv, juiceShopItems, relativeTo, checkControls,
};
