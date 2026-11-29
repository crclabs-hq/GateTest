'use strict';
/**
 * Judged rows in, verdict documents out, in the shape of
 * reliability-corpus/verdicts/*.json (schemaVersion 2) that
 * `applyJudgedSources` in src/core/rule-standing.js reads. Only the agreed set
 * of a calibrated family becomes verdicts, labelled `source: "ai-agreed"`;
 * disputed findings go to a separate human-review queue and never to standing.
 * Verdict rows carry an opaque fingerprint, not a path, so a private repository
 * leaks nothing; the review queue (not for the corpus directory) names the file.
 */
const { MIN_JUDGED } = require('../../../src/core/rule-standing');
const { familyOf } = require('./packet');
const { familyGate } = require('./calibration');
const { round4 } = require('./stats');

const VERDICT = Object.freeze({ TP: 'real', FP: 'false-positive', UNSURE: 'unsure' });

/** Counts of everything that did not become evidence, by reason. */
const tally = (list, key) => list.reduce((m, x) => { const k = key(x); m[k] = (m[k] || 0) + 1; return m; }, {});

/**
 * @param {{rows:Array, models:object, calibration:object|null, kappa:number|null, repoLabel:string, judgedOn:string, engine?:string}} o
 */
function buildOutputs({ rows, models, calibration, kappa, repoLabel, judgedOn, engine = 'unknown' }) {
  const agreed = []; const disputed = []; const notChecked = []; const invalid = [];
  for (const r of rows) {
    const nc = [r.a, r.b].find((j) => j.notChecked);
    if (nc) { notChecked.push({ id: r.id, reason: nc.invalidReason }); continue; }
    if (!r.a.valid || !r.b.valid) { invalid.push({ id: r.id, a: r.a.invalidReason || null, b: r.b.invalidReason || null }); continue; }
    (r.a.label === r.b.label ? agreed : disputed).push(r);
  }
  const verdicts = []; const gated = [];
  const kept = [];
  for (const r of agreed) {
    const fam = familyOf(r.packet.ruleId);
    const gate = familyGate(calibration, fam, models);
    if (!gate.ok) { gated.push({ id: r.id, rule: r.packet.ruleId, reason: gate.reason }); continue; }
    kept.push(r);
    verdicts.push({ i: verdicts.length + 1, module: fam, rule: r.packet.ruleId, verdict: VERDICT[r.a.label], fingerprint: r.id, source: 'ai-agreed', judges: { 'ai-a': models['ai-a'], 'ai-b': models['ai-b'] } });
  }
  const perRule = tally(verdicts, (v) => v.rule);
  const apply = Object.keys(perRule).filter((k) => perRule[k] >= MIN_JUDGED).sort();
  const counts = { findings: rows.length, agreed: agreed.length, emitted: verdicts.length, disputed: disputed.length, invalid: invalid.length, notChecked: notChecked.length + gated.length };
  const doc = {
    _comment: ['AI-judged verdicts: two independent judges with different prompts, and only findings both labelled identically, in a rule family whose calibrated agreed-accuracy met the threshold. `apply` lists the rules with at least MIN_JUDGED such rows. Rows carry an opaque fingerprint, not a path.'],
    schemaVersion: 2,
    id: `ai-agreed-${judgedOn}-${repoLabel.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
    source: { kind: 'ai-agreed', repository: repoLabel, judge: 'ai-a+ai-b', judges: models, judgedOn, engine, kappa: round4(kappa), calibration: calibration ? { cases: calibration.cases, threshold: calibration.threshold, promptVersion: calibration.promptVersion } : null, ...counts },
    apply,
    verdicts,
  };
  const review = {
    schemaVersion: 1, id: `${doc.id}-review`, note: 'Findings the two judges disagreed on, plus agreed findings in uncalibrated families. A human decides; nothing here feeds standing.',
    disputed: disputed.map((r) => ({ id: r.id, rule: r.packet.ruleId, file: r.packet.file, line: r.packet.line, a: { label: r.a.label, evidence: r.a.evidence, reason: r.a.reason }, b: { label: r.b.label, evidence: r.b.evidence, reason: r.b.reason } })),
    agreedButNotCalibrated: gated,
  };
  return { doc, review, counts, notChecked, invalid, gated, kept };
}

module.exports = { VERDICT, buildOutputs };
