'use strict';
/**
 * Calibration of the two judges against findings whose answer is known, and the
 * gate that follows from it (ADR-034 sections 3 and 9). A rule family gets
 * `ai-agreed` verdicts only if, on known cases of that family, the cases where
 * both judges agreed were labelled correctly at least 95% of the time with at
 * least MIN_AGREED such cases. Anything else is NOT CHECKED, never a pass.
 */
const fs = require('node:fs');
const path = require('node:path');
const { familyOf } = require('./packet');
const { combine, round4 } = require('./stats');
const { PROMPT_VERSION } = require('./prompts');
const { wilsonLowerBound } = require('../../../src/core/rule-standing');

const THRESHOLD = 0.95;
const MIN_AGREED = 20;
const SEED = 20261129;

/** Deterministic PRNG (mulberry32), the same seed the baseline sample used. */
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Round-robin over rule families after a seeded shuffle, so a small sample still covers every family. */
function sampleCases(cases, limit, seed = SEED) {
  const rand = rng(seed);
  const byFam = new Map();
  for (const c of cases) { const f = familyOf(c.finding.ruleId); if (!byFam.has(f)) byFam.set(f, []); byFam.get(f).push(c); }
  const queues = [...byFam.keys()].sort().map((k) => {
    const q = byFam.get(k);
    for (let i = q.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [q[i], q[j]] = [q[j], q[i]]; }
    return q;
  });
  const out = [];
  while (out.length < limit && queues.some((q) => q.length)) for (const q of queues) if (q.length && out.length < limit) out.push(q.shift());
  return out;
}

/**
 * Known cases from the hand-judged baseline: judgements.json joined to the scan
 * output (all.jsonl) for the finding message, with checkouts under reposDir.
 * The judges never see the hand judge's evidence text, only the finding.
 */
function casesFromBaseline({ judgementsFile, findingsFile, reposDir }) {
  const msgs = new Map();
  if (findingsFile) {
    for (const l of fs.readFileSync(findingsFile, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      const f = JSON.parse(l); const k = [f.repo, f.path, f.line, f.ruleId].join('\u0000');
      if (!msgs.has(k)) msgs.set(k, f.msg || '');
    }
  }
  const cases = []; const skipped = { noCheckout: 0, unsure: 0 };
  for (const j of JSON.parse(fs.readFileSync(judgementsFile, 'utf8'))) {
    if (j.label !== 'TP' && j.label !== 'FP') { skipped.unsure += 1; continue; }
    const root = path.join(reposDir, j.repo);
    if (!fs.existsSync(root)) { skipped.noCheckout += 1; continue; }
    const message = msgs.get([j.repo, j.path, j.line, j.ruleId].join('\u0000')) || '';
    cases.push({ source: 'hand-judged-baseline', root, truth: j.label, finding: { ruleId: j.ruleId, file: j.path, line: j.line, message } });
  }
  return { cases, skipped };
}

/**
 * Known cases from answer-key-precision output. The scorer keeps only capped
 * examples of false positives (files a rule fired on that the key calls safe),
 * so this side contributes FP truth only; it cannot measure true-positive
 * accuracy alone and the calibration says so.
 */
function casesFromKeyResults({ resultsFile, datasetsFile, keyDir }) {
  const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  const scanRoot = new Map(JSON.parse(fs.readFileSync(datasetsFile, 'utf8')).datasets.map((d) => [d.id, d.scanRoot || '.']));
  const cases = []; const skipped = { noCheckout: 0 };
  for (const ds of results.datasets || []) {
    const root = path.join(keyDir, ds.id, ds.sha, scanRoot.get(ds.id) || '.');
    for (const r of ds.rules || []) {
      for (const file of (r.examples || {}).fp || []) {
        if (!fs.existsSync(path.join(root, file))) { skipped.noCheckout += 1; continue; }
        cases.push({ source: `answer-key:${ds.id}`, root, truth: 'FP', finding: { ruleId: r.rule, file, line: 1, message: '' } });
      }
    }
  }
  return { cases, skipped };
}

const acc = (c, n) => (n ? round4(c / n) : null);

/** Score judged known cases: per judge, per agreed set, per family. */
function computeCalibration({ rows, models, truthById, sources = [] }) {
  const judged = rows.filter((r) => truthById.has(r.id));
  const judge = (side) => {
    const ok = judged.filter((r) => r[side].valid);
    const correct = ok.filter((r) => r[side].label === truthById.get(r.id).truth).length;
    return { judged: judged.length, valid: ok.length, invalid: judged.length - ok.length, correct, accuracy: acc(correct, ok.length) };
  };
  const { agreed, disputed, kappa } = combine(judged);
  const decided = agreed.filter((r) => r.a.label !== 'UNSURE');
  const right = (r) => r.a.label === truthById.get(r.id).truth;
  const families = {};
  for (const r of judged) {
    const f = (families[familyOf(truthById.get(r.id).ruleId)] ||= { cases: 0, agreed: 0, agreedCorrect: 0 });
    f.cases += 1;
    if (agreed.includes(r) && r.a.label !== 'UNSURE') { f.agreed += 1; if (right(r)) f.agreedCorrect += 1; }
  }
  for (const f of Object.values(families)) {
    f.agreedAccuracy = acc(f.agreedCorrect, f.agreed);
    f.wilsonLowerBound = round4(wilsonLowerBound(f.agreedCorrect, f.agreed));
    f.pass = f.agreed >= MIN_AGREED && f.wilsonLowerBound >= THRESHOLD;
  }
  return {
    schemaVersion: 1, promptVersion: PROMPT_VERSION, models, threshold: THRESHOLD, minAgreed: MIN_AGREED, sources,
    cases: judged.length, judges: { 'ai-a': judge('a'), 'ai-b': judge('b') },
    kappa: round4(kappa), kappaPairs: agreed.length + disputed.length,
    agreed: { n: agreed.length, decided: decided.length, correct: decided.filter(right).length, accuracy: acc(decided.filter(right).length, decided.length) },
    disputed: disputed.length, families,
  };
}

/**
 * May this family receive ai-agreed verdicts under this calibration and these models?
 * @returns {{ok:boolean, reason:string}}
 */
function familyGate(calibration, family, models) {
  if (!calibration) return { ok: false, reason: 'no-calibration' };
  if (calibration.promptVersion !== PROMPT_VERSION) return { ok: false, reason: 'calibrated-on-other-prompts' };
  if (calibration.models['ai-a'] !== models['ai-a'] || calibration.models['ai-b'] !== models['ai-b']) return { ok: false, reason: 'calibrated-on-other-models' };
  const f = (calibration.families || {})[family];
  if (!f) return { ok: false, reason: 'family-not-calibrated' };
  if (f.agreed < (calibration.minAgreed || MIN_AGREED)) return { ok: false, reason: `calibration-too-thin (${f.agreed} agreed)` };
  const lower = wilsonLowerBound(f.agreedCorrect, f.agreed);
  if (!(lower >= (calibration.threshold || THRESHOLD))) return { ok: false, reason: `calibrated-accuracy-below-${THRESHOLD} (wilson lower bound ${round4(lower)}, accuracy ${f.agreedAccuracy})` };
  return { ok: true, reason: 'calibrated' };
}

module.exports = { THRESHOLD, MIN_AGREED, SEED, sampleCases, casesFromBaseline, casesFromKeyResults, computeCalibration, familyGate };
