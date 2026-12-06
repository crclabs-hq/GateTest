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
const {
  adjudicateFindingJudgments,
  rollupRuleStandingFromJudgments,
} = require('../../../src/core/judging-adjudication');
const { familyOf } = require('./packet');
const { familyGate } = require('./calibration');
const { round4 } = require('./stats');

const VERDICT = Object.freeze({ TP: 'real', FP: 'false-positive', UNSURE: 'unsure' });

/** Counts of everything that did not become evidence, by reason. */
const tally = (list, key) => list.reduce((m, x) => { const k = key(x); m[k] = (m[k] || 0) + 1; return m; }, {});

const normVerdict = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : null);

function toJudgeEntry(side, defaultId, model, includeModel) {
  if (!side || typeof side !== 'object') return null;
  const entry = { judgeId: side.judgeId || defaultId, verdict: normVerdict(side.label || side.verdict) };
  if (includeModel && model) entry.model = model;
  if (side.provider) entry.provider = side.provider;
  return entry;
}

function toJudgmentRecord(r, models, rawAdj, strictIndependence) {
  const modelA = (r.a && r.a.model) || (models && models['ai-a']) || null;
  const modelB = (r.b && r.b.model) || (models && models['ai-b']) || null;
  const includeModel = strictIndependence === true || Boolean(modelA && modelB && modelA !== modelB);
  const rec = {
    findingId: r.id,
    ruleId: r.packet && r.packet.ruleId,
    judgeA: toJudgeEntry(r.a, 'ai-a', modelA, includeModel),
    judgeB: toJudgeEntry(r.b, 'ai-b', modelB, includeModel),
  };
  if (rawAdj !== undefined && rawAdj !== null) {
    rec.adjudicator = typeof rawAdj === 'object'
      ? {
        judgeId: rawAdj.judgeId,
        verdict: normVerdict(rawAdj.verdict || rawAdj.label),
        ...(rawAdj.model ? { model: rawAdj.model } : {}),
        ...(rawAdj.provider ? { provider: rawAdj.provider } : {}),
      }
      : rawAdj;
  }
  return rec;
}

/**
 * @param {{rows:Array, models:object, calibration:object|null, kappa:number|null, repoLabel:string, judgedOn:string, engine?:string, adjudications?:object|null, strictIndependence?:boolean, unparsedFiles?:number}} o
 */
function buildOutputs({
  rows, models, calibration, kappa, repoLabel, judgedOn,
  engine = 'unknown', adjudications = null, strictIndependence = false, unparsedFiles = 0,
}) {
  const agreed = []; const adjudicated = []; const disputed = [];
  const notChecked = []; const invalid = []; const blocked = [];
  const judgmentRecords = [];

  for (const r of rows) {
    const rawAdj = r.adjudicator !== undefined
      ? r.adjudicator
      : (adjudications && Object.prototype.hasOwnProperty.call(adjudications, r.id) ? adjudications[r.id] : undefined);
    if (!r.a || !r.b) {
      const rec = toJudgmentRecord(r, models, rawAdj, strictIndependence);
      const outcome = adjudicateFindingJudgments(rec);
      judgmentRecords.push(rec);
      notChecked.push({ id: r.id, reason: outcome.reasonCode });
      continue;
    }
    const nc = [r.a, r.b].find((j) => j.notChecked);
    if (nc) { notChecked.push({ id: r.id, reason: nc.invalidReason }); continue; }
    if (!r.a.valid || !r.b.valid) { invalid.push({ id: r.id, a: r.a.invalidReason || null, b: r.b.invalidReason || null }); continue; }
    const rec = toJudgmentRecord(r, models, rawAdj, strictIndependence);
    judgmentRecords.push(rec);
    const outcome = adjudicateFindingJudgments(rec);
    if (outcome.status === 'BLOCKED') {
      blocked.push({ id: r.id, rule: r.packet.ruleId, reasonCode: outcome.reasonCode, reason: outcome.reason });
    } else if (outcome.reasonCode === 'CONSENSUS') {
      agreed.push({ row: r, verdict: outcome.verdict, outcome });
    } else if (outcome.reasonCode === 'ADJUDICATED') {
      adjudicated.push({ row: r, verdict: outcome.verdict, outcome, adjudicator: rec.adjudicator });
    } else if (outcome.reasonCode === 'PENDING_ADJUDICATION') {
      disputed.push(r);
    } else if (outcome.reasonCode === 'INVALID_ADJUDICATOR') {
      invalid.push({ id: r.id, a: null, b: null, adjudicator: outcome.reason });
      disputed.push(r);
    } else {
      notChecked.push({ id: r.id, reason: outcome.reasonCode });
    }
  }

  const verdicts = []; const gated = []; const kept = [];
  for (const item of [...agreed, ...adjudicated]) {
    const r = item.row;
    const fam = familyOf(r.packet.ruleId);
    const gate = familyGate(calibration, fam, models);
    if (!gate.ok) { gated.push({ id: r.id, rule: r.packet.ruleId, reason: gate.reason }); continue; }
    kept.push(r);
    const labelKey = item.verdict.toUpperCase();
    const rowOut = {
      i: verdicts.length + 1, module: fam, rule: r.packet.ruleId, verdict: VERDICT[labelKey],
      fingerprint: r.id, source: item.outcome.adjudicated ? 'ai-adjudicated' : 'ai-agreed',
      judges: { 'ai-a': models['ai-a'], 'ai-b': models['ai-b'] },
    };
    if (item.outcome.adjudicated && item.adjudicator && item.adjudicator.judgeId) {
      rowOut.adjudicator = item.adjudicator.judgeId;
    }
    verdicts.push(rowOut);
  }

  const standingRollup = rollupRuleStandingFromJudgments(judgmentRecords, {
    unparsedFiles: (Number.isInteger(unparsedFiles) && unparsedFiles > 0 ? unparsedFiles : 0) + notChecked.length,
  });
  const perRule = tally(verdicts, (v) => v.rule);
  const apply = Object.keys(perRule).filter((k) => perRule[k] >= MIN_JUDGED).sort();
  const counts = {
    findings: rows.length, agreed: agreed.length, adjudicated: adjudicated.length,
    emitted: verdicts.length, disputed: disputed.length, invalid: invalid.length,
    blocked: blocked.length, notChecked: notChecked.length + gated.length + blocked.length,
  };
  const doc = {
    _comment: ['AI-judged verdicts: two independent judges with different prompts, and only findings both labelled identically (or resolved by an independent third adjudicator), in a rule family whose calibrated agreed-accuracy met the threshold. `apply` lists the rules with at least MIN_JUDGED such rows. Rows carry an opaque fingerprint, not a path.'],
    schemaVersion: 2,
    id: `ai-agreed-${judgedOn}-${repoLabel.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`,
    source: { kind: 'ai-agreed', repository: repoLabel, judge: 'ai-a+ai-b', judges: models, judgedOn, engine, kappa: round4(kappa), calibration: calibration ? { cases: calibration.cases, threshold: calibration.threshold, promptVersion: calibration.promptVersion } : null, ...counts },
    apply,
    verdicts,
  };
  const review = {
    schemaVersion: 1, id: `${doc.id}-review`, note: 'Findings the two judges disagreed on, plus agreed findings in uncalibrated families and blocked non-independent pairs. A human decides; nothing here feeds standing.',
    disputed: disputed.map((r) => ({ id: r.id, rule: r.packet.ruleId, file: r.packet.file, line: r.packet.line, a: { label: r.a.label, evidence: r.a.evidence, reason: r.a.reason }, b: { label: r.b.label, evidence: r.b.evidence, reason: r.b.reason } })),
    agreedButNotCalibrated: gated,
    blocked,
    standingRollup,
  };
  return { doc, review, counts, notChecked, invalid, blocked, adjudicated, gated, kept, standingRollup };
}

module.exports = { VERDICT, toJudgmentRecord, buildOutputs };
