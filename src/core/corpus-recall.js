'use strict';
/**
 * Per-module planted-bug recall evaluator & monotonic floor ratchet (GT-F.132).
 * Reads floors & precision ceilings directly from reliability-corpus/ (single source of truth).
 * Three-state honesty: every module resolves to PASSED, FAILED, or NOT CHECKED.
 */

const fs = require('fs');
const path = require('path');

const CORPUS_DIR = path.resolve(__dirname, '..', '..', 'reliability-corpus');
const STATUS = Object.freeze({ PASSED: 'PASSED', FAILED: 'FAILED', NOT_CHECKED: 'NOT CHECKED' });
const LANGUAGE_PRECISION_REPOS = Object.freeze({ go: 'gin', python: 'flask', java: 'spring-petclinic', rust: 'axum' });
const NODEGOAT_PRECISION_REPO = 'express';

function readJsonStrict(filePath) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch (err) { throw new Error(`corpus-recall: cannot read ${filePath}: ${err.message}`); }
  try { return JSON.parse(raw); } catch (err) { throw new Error(`corpus-recall: invalid JSON in ${filePath}: ${err.message}`); }
}

/** Load canonical recall floors and precision ceilings from reliability-corpus/. */
function loadCorpusRecallSpec(corpusDir = CORPUS_DIR) {
  const langDoc = readJsonStrict(path.join(corpusDir, 'language-recall.json'));
  const plantedDoc = readJsonStrict(path.join(corpusDir, 'nodegoat-planted.json'));
  const realWorldDoc = readJsonStrict(path.join(corpusDir, 'real-world.json'));
  if (!langDoc || typeof langDoc.languages !== 'object' || !langDoc.languages) throw new Error('corpus-recall: language-recall.json missing "languages" map');
  if (!plantedDoc || !Array.isArray(plantedDoc.vulns)) throw new Error('corpus-recall: nodegoat-planted.json missing "vulns" array');
  if (!realWorldDoc || !Array.isArray(realWorldDoc.repos)) throw new Error('corpus-recall: real-world.json missing "repos" array');

  const realWorldCeilings = {};
  let nodegoatMinBlocking = null;
  for (const repo of realWorldDoc.repos) {
    if (Number.isInteger(repo.maxBlocking)) realWorldCeilings[repo.name] = repo.maxBlocking;
    if (repo.name === plantedDoc.repo && Number.isInteger(repo.minBlocking)) nodegoatMinBlocking = repo.minBlocking;
  }

  const languageFloors = {};
  for (const [mod, spec] of Object.entries(langDoc.languages)) {
    if (!spec || !Number.isInteger(spec.minCaught) || !Number.isInteger(spec.maxFalsePositives)) throw new Error(`corpus-recall: invalid floor for language module "${mod}"`);
    const repoName = LANGUAGE_PRECISION_REPOS[mod] || null;
    const ceiling = repoName && Number.isInteger(realWorldCeilings[repoName]) ? realWorldCeilings[repoName] : null;
    languageFloors[mod] = { module: mod, source: 'language-recall.json', minDetected: spec.minCaught, maxFalsePositives: spec.maxFalsePositives, precisionCeilingRepo: repoName, precisionCeiling: ceiling };
  }

  const nodegoatFloors = {};
  let judgedPlanted = 0;
  let recallGaps = 0;
  const expressCeiling = Number.isInteger(realWorldCeilings[NODEGOAT_PRECISION_REPO]) ? realWorldCeilings[NODEGOAT_PRECISION_REPO] : null;
  for (const v of plantedDoc.vulns) {
    if (v.expect === 'not-blocking') { recallGaps += 1; continue; }
    if (v.expect !== 'blocks' || !Array.isArray(v.rules) || v.rules.length === 0) continue;
    judgedPlanted += 1;
    const mod = v.rules[0].module;
    if (!nodegoatFloors[mod]) nodegoatFloors[mod] = { module: mod, source: 'nodegoat-planted.json', minDetected: 0, planted: 0, maxFalsePositives: null, precisionCeilingRepo: NODEGOAT_PRECISION_REPO, precisionCeiling: expressCeiling, vulnIds: [] };
    nodegoatFloors[mod].minDetected += 1;
    nodegoatFloors[mod].planted += 1;
    nodegoatFloors[mod].vulnIds.push(v.id);
  }

  const ceilingValues = Object.values(realWorldCeilings);
  return {
    languageFloors, nodegoatFloors, plantedVulns: plantedDoc.vulns, realWorldCeilings,
    realWorldSummary: {
      cleanRepoCount: ceilingValues.length,
      zeroCeilingRepos: ceilingValues.filter((c) => c === 0).length,
      totalMaxBlocking: ceilingValues.reduce((sum, n) => sum + n, 0),
      nodegoatMinBlocking, nodegoatJudgedPlanted: judgedPlanted, nodegoatRecallGaps: recallGaps,
    },
  };
}

/** Tally per-module planted vulnerability detections from a NodeGoat findings list. */
function collectNodegoatObservations(plantedVulns, findings) {
  if (!Array.isArray(findings)) return {};
  const obs = {};
  for (const v of plantedVulns || []) {
    if (v.expect !== 'blocks' || !Array.isArray(v.rules) || v.rules.length === 0) continue;
    const mod = v.rules[0].module;
    if (!obs[mod]) obs[mod] = { module: mod, detected: 0, planted: 0 };
    obs[mod].planted += 1;
    const hit = findings.some((f) => f && f.blocking === true && !f.foldedInto && f.file === v.file && f.line === v.line
      && v.rules.some((r) => r.module === f.module && r.rule === f.rule));
    if (hit) obs[mod].detected += 1;
  }
  return obs;
}

function toRecordMap(input) {
  const map = new Map();
  if (Array.isArray(input)) {
    for (const item of input) if (item && typeof item.module === 'string') map.set(item.module, item);
  } else if (input && typeof input === 'object') {
    for (const [key, val] of Object.entries(input)) if (val && typeof val === 'object') map.set(val.module || key, val);
  }
  return map;
}

/** Evaluate observed per-module planted-bug recall against published floors (fail closed). */
function evaluateModuleRecall(floors, observations) {
  const obsMap = toRecordMap(observations);
  const rows = [];
  for (const [mod, floor] of toRecordMap(floors).entries()) {
    const obs = obsMap.get(mod);
    const hasRun = Boolean(obs && obs.notChecked !== true
      && Number.isInteger(obs.detected) && obs.detected >= 0
      && Number.isInteger(obs.planted) && obs.planted > 0);
    const base = {
      module: mod, source: floor.source || 'corpus', floor: floor.minDetected,
      maxFalsePositives: Number.isInteger(floor.maxFalsePositives) ? floor.maxFalsePositives : null,
      precisionCeiling: Number.isInteger(floor.precisionCeiling) ? floor.precisionCeiling : null,
      precisionCeilingRepo: floor.precisionCeilingRepo || null,
    };
    if (!hasRun) {
      rows.push({ ...base, detected: null, planted: Number.isInteger(floor.planted) ? floor.planted : null, recallPct: null, delta: null, falsePositives: null, status: STATUS.NOT_CHECKED, reason: (obs && obs.reason) || `${mod}: module not executed in this run` });
      continue;
    }
    const recallPct = Math.round((obs.detected / obs.planted) * 100);
    const delta = obs.detected - floor.minDetected;
    const fp = Number.isInteger(obs.falsePositives) ? obs.falsePositives : null;
    let status = STATUS.PASSED;
    let reason = null;
    if (obs.detected < floor.minDetected) {
      status = STATUS.FAILED;
      reason = `${mod}: recall dropped to ${obs.detected}/${obs.planted} (${recallPct}%), below floor ${floor.minDetected} (delta ${delta})`;
    } else if (base.maxFalsePositives !== null && fp !== null && fp > base.maxFalsePositives) {
      status = STATUS.FAILED;
      reason = `${mod}: ${fp} false positive(s) exceeded ceiling ${base.maxFalsePositives}`;
    }
    rows.push({ ...base, detected: obs.detected, planted: obs.planted, recallPct, delta, falsePositives: fp, status, reason });
  }
  const failed = rows.filter((r) => r.status === STATUS.FAILED);
  const notChecked = rows.filter((r) => r.status === STATUS.NOT_CHECKED);
  const measured = rows.filter((r) => r.status !== STATUS.NOT_CHECKED);
  const status = failed.length > 0 ? STATUS.FAILED : (notChecked.length > 0 ? STATUS.NOT_CHECKED : STATUS.PASSED);
  return {
    passed: failed.length === 0 && notChecked.length === 0, hasRegressions: failed.length > 0, status, rows,
    failures: failed.map((r) => r.reason), unrunReasons: notChecked.map((r) => r.reason),
    totals: {
      modules: rows.length, measured: measured.length, passed: rows.filter((r) => r.status === STATUS.PASSED).length,
      failed: failed.length, notChecked: notChecked.length,
      detected: measured.reduce((n, r) => n + r.detected, 0), planted: measured.reduce((n, r) => n + r.planted, 0),
    },
  };
}

/** Monotonic ratchet: minDetected only rises, maxFalsePositives only falls. */
function ratchetRecallFloors(floors, observations) {
  const obsMap = toRecordMap(observations);
  const next = {};
  for (const [mod, floor] of Object.entries(floors || {})) {
    const obs = obsMap.get(mod);
    if (!obs || obs.notChecked === true || !Number.isInteger(obs.detected)) { next[mod] = { ...floor }; continue; }
    const fpCeil = Number.isInteger(floor.maxFalsePositives) && Number.isInteger(obs.falsePositives)
      ? Math.min(floor.maxFalsePositives, obs.falsePositives) : floor.maxFalsePositives;
    next[mod] = { ...floor, minDetected: Math.max(floor.minDetected, obs.detected), maxFalsePositives: fpCeil };
  }
  return next;
}

/** Render per-module recall table (`module | detected | planted | recall% | floor | status`). */
function formatRecallTable(evaluation) {
  const lines = ['module          | detected | planted | recall% | floor | status', '----------------|----------|---------|---------|-------|------------'];
  for (const r of evaluation.rows || []) {
    const det = r.detected === null ? 'n/a' : String(r.detected);
    const plt = r.planted === null ? 'n/a' : String(r.planted);
    const pct = r.recallPct === null ? 'n/a' : `${r.recallPct}%`;
    lines.push(`${r.module.padEnd(15)} | ${det.padEnd(8)} | ${plt.padEnd(7)} | ${pct.padEnd(7)} | ${String(r.floor).padEnd(5)} | ${r.status}`);
  }
  return lines.join('\n');
}

/** Render combined precision-ceiling and planted-bug recall table side by side. */
function formatPrecisionRecallSummary(evaluation, realWorldSummary = null) {
  const lines = ['module          | recall        | floor | fp/ceiling | precision-ceiling      | status', '----------------|---------------|-------|------------|------------------------|------------'];
  for (const r of evaluation.rows || []) {
    const rec = r.detected === null ? 'n/a' : `${r.detected}/${r.planted} (${r.recallPct}%)`;
    const fp = r.maxFalsePositives === null ? 'n/a' : `${r.falsePositives === null ? 'n/a' : r.falsePositives}/${r.maxFalsePositives}`;
    const rw = r.precisionCeilingRepo && r.precisionCeiling !== null ? `${r.precisionCeilingRepo}<=${r.precisionCeiling}` : 'n/a';
    lines.push(`${r.module.padEnd(15)} | ${rec.padEnd(13)} | ${(`>=${r.floor}`).padEnd(5)} | ${fp.padEnd(10)} | ${rw.padEnd(22)} | ${r.status}`);
  }
  if (realWorldSummary) {
    lines.push(`corpus ceilings: ${realWorldSummary.zeroCeilingRepos}/${realWorldSummary.cleanRepoCount} repos at 0 maxBlocking (sum ${realWorldSummary.totalMaxBlocking}) | NodeGoat floor: >=${realWorldSummary.nodegoatMinBlocking} blocking, ${realWorldSummary.nodegoatJudgedPlanted} judged planted (${realWorldSummary.nodegoatRecallGaps} gap)`);
  }
  return lines.join('\n');
}

module.exports = {
  CORPUS_DIR, STATUS, loadCorpusRecallSpec, collectNodegoatObservations,
  evaluateModuleRecall, ratchetRecallFloors, formatRecallTable, formatPrecisionRecallSummary,
};
