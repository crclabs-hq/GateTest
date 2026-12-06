'use strict';
/**
 * Rule-noise leaderboard maths (the Fifty, move 07) — pure, so it is tested
 * without a database. Input: one row per scan, each carrying the per-rule
 * `{ id, fired, silenced }` counts the recorder ships. Output: per rule, how
 * often it appeared, how often a team had silenced it, and the silenced rate.
 *
 * The rate is a PROXY for false positives, named honestly: a silenced rule is
 * a rule someone judged not worth acting on in their repository, which is the
 * strongest signal the flywheel has without reading their code. A rule seen
 * in fewer than MIN_SCANS scans is reported with `thin: true` rather than
 * ranked — three repos are not a population.
 *
 * Every id is reduced to its class here, so a row stored by an older client
 * (`dependencies:wildcard:npm:<package>`) publishes the rule, never the package. A pooled class
 * is several rules under one name, so it has no rate: it is left out and counted in `pooled`.
 */

const { classRuleCounts, isPooledClass, classListAvailable, CLASS_LIST_NOT_CHECKED } = require('../../../src/core/rule-identity');
const { computeActedOnRate } = require('../../../src/core/acted-on-rate');

const MIN_SCANS = 5;
const DEFAULT_MIN_SILENCED_RATE = 0.2; // the Fifty, move 08: "retire any rule above 20%"

// A rate is only trustworthy with enough underlying findings, not just
// enough scans — a rule that fired twice across ten scans has a
// 100%-looking rate that means nothing. This floor is on total findings
// (fired + silenced), a different axis from MIN_SCANS (population of
// scans). One definition, imported by the /api/noise route and
// scripts/generate-rule-demotions.js — never re-typed.
const MIN_FINDINGS_FLOOR = 50;

// Telemetry-poisoning guards (GT-S.16, ADR-015 section 3.2.3; Doctrine 16).
// One home, imported by scripts/generate-rule-demotions.js, never re-typed.
//  - An org's silences count at most MAX_SILENCES_PER_ORG toward one rule's
//    rate, so one org (or one script) cannot move the rate by volume.
//  - A rule is demotable only when at least MIN_DISTINCT_ORGS distinct orgs
//    silenced it. D = 5 is the same population floor as MIN_SCANS: five
//    independent teams are the least that is not an anecdote. K = 10 means
//    five orgs at the cap give 50 counted silences, so the 50-finding floor
//    and the 20% line stay reachable by a real population and by nobody else.
//  - `fired` is not capped: inflating it only lowers the rate, the safe way.
// `org` on a row is an opaque, already-anonymised org key. A row without one
// is unattributed and counts toward nothing (fail closed).
const MAX_SILENCES_PER_ORG = 10;
const MIN_DISTINCT_ORGS = 5;

/**
 * Org-guarded per-rule aggregate. Same rule shape as aggregateRuleNoise plus
 * `orgs` (distinct orgs that silenced it) and `rawSilenced` (uncapped).
 * @returns {{ok:false, reason:string, unattributed:number}|{ok:true, scans:number, unattributed:number, rules:Array}}
 */
function aggregateRuleNoiseByOrg(rows, opts = {}) {
  const cap = Number.isInteger(opts.maxPerOrg) ? opts.maxPerOrg : MAX_SILENCES_PER_ORG;
  const minScans = Number.isInteger(opts.minScans) ? opts.minScans : MIN_SCANS;
  const list = Array.isArray(rows) ? rows : [];
  if (!classListAvailable()) return { ok: false, reason: CLASS_LIST_NOT_CHECKED, unattributed: list.length };
  const attributed = list.filter((r) => r && typeof r.org === 'string' && r.org.length > 0);
  const unattributed = list.length - attributed.length;
  if (attributed.length === 0) {
    return { ok: false, reason: 'org identity unavailable', unattributed };
  }
  const byRule = new Map();
  const pooled = new Set();
  let scans = 0;
  for (const row of attributed) {
    const rules = classRuleCounts(row.rules);
    if (rules.length === 0) continue;
    scans++;
    for (const { id, fired, silenced } of rules) {
      if (fired + silenced === 0) continue;
      if (isPooledClass(id)) { pooled.add(id); continue; }
      const e = byRule.get(id) || { id, module: id.split(':')[0], scans: 0, fired: 0, byOrg: new Map() };
      e.scans++;
      e.fired += fired;
      e.byOrg.set(row.org, (e.byOrg.get(row.org) || 0) + silenced);
      byRule.set(id, e);
    }
  }
  const out = [...byRule.values()].map((e) => {
    let silenced = 0;
    let rawSilenced = 0;
    let orgs = 0;
    for (const n of e.byOrg.values()) {
      rawSilenced += n;
      silenced += Math.min(cap, n);
      if (n > 0) orgs++;
    }
    const total = e.fired + silenced;
    return {
      id: e.id, module: e.module, scans: e.scans, fired: e.fired, silenced, rawSilenced, orgs,
      silencedRate: total > 0 ? silenced / total : 0,
      thin: e.scans < minScans,
    };
  });
  return { ok: true, scans, unattributed, pooled: pooled.size, rules: out };
}

function aggregateRuleNoise(rows, opts = {}) {
  const minScans = Number.isInteger(opts.minScans) ? opts.minScans : MIN_SCANS;
  const byRule = new Map();
  const pooled = new Set();
  let scans = 0;
  for (const row of rows || []) {
    const rules = classRuleCounts(row && row.rules);
    if (rules.length === 0) continue;
    scans++;
    for (const { id, fired, silenced, fixed = 0, dismissed = 0 } of rules) {
      if (fired + silenced + fixed + dismissed === 0) continue;
      if (isPooledClass(id)) { pooled.add(id); continue; }
      const e = byRule.get(id) || { id, module: id.split(':')[0], scans: 0, scansSilenced: 0, fired: 0, silenced: 0, fixed: 0, dismissed: 0 };
      e.scans++;
      if (silenced > 0) e.scansSilenced++;
      e.fired += fired;
      e.silenced += silenced;
      e.fixed += fixed;
      e.dismissed += dismissed;
      byRule.set(id, e);
    }
  }
  const rules = [...byRule.values()].map((e) => ({
    ...e,
    // Findings the team silenced, over every finding the rule produced.
    silencedRate: e.fired + e.silenced > 0 ? e.silenced / (e.fired + e.silenced) : 0,
    // Repos-as-scans that silenced it, over scans it appeared in.
    silencedScanRate: e.scans > 0 ? e.scansSilenced / e.scans : 0,
    // Acted-on rate: fixed / (fixed + dismissed), or null (not checked) when 0 outcomes.
    actedOnRate: computeActedOnRate({ fixed: e.fixed, dismissed: e.dismissed }).actedOnRate,
    thin: e.scans < minScans,
  }));
  rules.sort((a, b) => {
    if (a.thin !== b.thin) return a.thin ? 1 : -1;
    if (b.silencedRate !== a.silencedRate) return b.silencedRate - a.silencedRate;
    if (b.silenced !== a.silenced) return b.silenced - a.silenced;
    return a.id < b.id ? -1 : 1;
  });
  return { scans, rules, minScans, pooled: pooled.size };
}

/** Rules over the retirement line (move 08), ranked and not thin. */
function candidatesForRetirement(agg, rate = DEFAULT_MIN_SILENCED_RATE) {
  return agg.rules.filter((r) => !r.thin && r.silencedRate > rate);
}

/**
 * The worst-first publication table for GET /api/noise (move 08): one row
 * per rule with exactly the fields a demotion decision needs, sorted
 * noisiest first. `candidate` is true only when BOTH floors clear — enough
 * findings to trust the rate (sampleSize >= floor) AND the rate itself is
 * over the retirement line — never on rate alone, so a rule seen twice
 * can't look like a demotion candidate.
 */
function noisePublication(agg, opts = {}) {
  const rate = typeof opts.rate === 'number' ? opts.rate : DEFAULT_MIN_SILENCED_RATE;
  const floor = Number.isInteger(opts.floor) ? opts.floor : MIN_FINDINGS_FLOOR;
  const rows = agg.rules.map((r) => {
    const sampleSize = r.fired + r.silenced;
    return {
      id: r.id,
      module: r.module,
      sampleSize,
      silencedRate: r.silencedRate,
      actedOnRate: r.actedOnRate ?? null,
      candidate: !r.thin && sampleSize >= floor && r.silencedRate > rate,
    };
  });
  rows.sort((a, b) => (
    b.silencedRate - a.silencedRate || b.sampleSize - a.sampleSize || (a.id < b.id ? -1 : 1)
  ));
  return rows;
}

module.exports = {
  aggregateRuleNoise,
  aggregateRuleNoiseByOrg,
  MAX_SILENCES_PER_ORG,
  MIN_DISTINCT_ORGS,
  candidatesForRetirement,
  noisePublication,
  MIN_SCANS,
  MIN_FINDINGS_FLOOR,
  DEFAULT_MIN_SILENCED_RATE,
};
