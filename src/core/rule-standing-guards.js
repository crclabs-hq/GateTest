'use strict';
/**
 * Verdict deduplication and ADR-034 §3/§7 promotion guards for rule standing.
 * Kept alongside src/core/rule-standing.js so the standing engine stays cohesive
 * without growing legacy files past the PR-size ceiling.
 */

const MAX_PER_REPO = 5; // ADR-034 §3: cap true positives credited per repository per rule
const MIN_DISTINCT_REPOS = 12; // ADR-034 §3: floor max(12, ceil(n / 5)) distinct repositories
const CLOPPER_PEARSON_ALPHA = 0.05; // ADR-034 §3: one-sided 95% exact binomial lower bound
const minDistinctRepos = (n) => Math.max(MIN_DISTINCT_REPOS, Math.ceil((n || 0) / MAX_PER_REPO));

const LANCZOS_COEFFS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028,
  771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

function logGamma(z) {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const w = z - 1;
  let x = LANCZOS_COEFFS[0];
  for (let i = 1; i < LANCZOS_COEFFS.length; i += 1) x += LANCZOS_COEFFS[i] / (w + i);
  const t = w + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (w + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Exact binomial upper tail P(Bin(n, p) >= tp), computed via log-gamma. */
function binomUpperTail(tp, n, p, lgN) {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  if (tp > n / 2) {
    let sum = 0;
    for (let k = tp; k <= n; k += 1) {
      sum += Math.exp(lgN - logGamma(k + 1) - logGamma(n - k + 1) + k * logP + (n - k) * logQ);
    }
    return sum;
  }
  let lower = 0;
  for (let k = 0; k < tp; k += 1) {
    lower += Math.exp(lgN - logGamma(k + 1) - logGamma(n - k + 1) + k * logP + (n - k) * logQ);
  }
  return Math.max(0, 1 - lower);
}

/**
 * Exact one-sided (1 - alpha) Clopper-Pearson lower bound of `tp` successes in
 * `n` trials (ADR-034 §3); null when n <= 0 or alpha is invalid.
 * @param {number} tp
 * @param {number} n
 * @param {number} [alpha]
 * @returns {number|null}
 */
function clopperPearsonLowerBound(tp, n, alpha = CLOPPER_PEARSON_ALPHA) {
  if (!Number.isFinite(tp) || !Number.isFinite(n) || !(n > 0) || !(alpha > 0 && alpha < 1)) return null;
  if (tp <= 0) return 0;
  if (tp >= n) return Math.pow(alpha, 1 / n);
  const lgN = logGamma(n + 1);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 64; i += 1) {
    const mid = (lo + hi) / 2;
    if (binomUpperTail(tp, n, mid, lgN) > alpha) hi = mid;
    else lo = mid;
  }
  return Math.max(0, (lo + hi) / 2);
}

/**
 * The identities one judged row answers to: its fingerprint, and (repo, file, line, rule).
 * Two rows are the same finding when they share ANY key (applyJudgedSources unions them).
 */
function verdictKeys(v, src) {
  const keys = [];
  if (v.fingerprint) keys.push(`fp:${v.rule}\u0000${v.fingerprint}`);
  const repo = v.repo || (src.source || {}).repository;
  if (repo && v.file && v.line !== undefined && v.line !== null) keys.push(`loc:${repo}\u0000${v.file}\u0000${v.line}\u0000${v.rule}`);
  return keys;
}

const judgedOnOf = (src) => String((src.source || {}).judgedOn || '');
/** Total order over sources (date, then id): file read order never affects standing. */
const bySourceOrder = (a, b) => {
  const da = judgedOnOf(a), db = judgedOnOf(b);
  if (da !== db) return da < db ? -1 : 1;
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
};

/** real / acceptable are true positives; false-positive and unsure count against the rule. */
const VERDICT_CLASS = { real: 'real', acceptable: 'acceptable', 'false-positive': 'fp', unsure: 'unsure' };
const CLASS_RANK = { fp: 3, unsure: 2, real: 1, acceptable: 1 };

/** Union-find over rows: rows sharing any identity key land in one cluster (a finding). */
function clusterRows(rows) {
  const parent = rows.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const owner = new Map();
  rows.forEach((r, i) => {
    for (const k of r.keys) {
      if (owner.has(k)) parent[find(i)] = find(owner.get(k)); else owner.set(k, i);
    }
  });
  return (i) => find(i);
}

/**
 * Resolve one finding judged by several rows, conservatively: any false positive makes it
 * one; else any unsure makes it unsure; a true positive stands only when every judgement is true.
 */
function resolveFinding(members) {
  const worst = members.reduce((w, m) => (CLASS_RANK[m.cls] > CLASS_RANK[w] ? m.cls : w), members[0].cls);
  const cls = worst === 'real' || worst === 'acceptable' ? (members.some((m) => m.cls === 'real') ? 'real' : 'acceptable') : worst;
  return { cls, conflict: members.some((m) => m.cls === 'fp') && members.some((m) => m.cls === 'real' || m.cls === 'acceptable') };
}

/**
 * One finding per cluster among ALL of a rule's rows, resolved over every judgement in it.
 */
function resolveRows(rows, rootOf, counts, credit) {
  const groups = new Map();
  for (const r of rows) {
    const root = rootOf(r.index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  }
  return [...groups.values()].filter(counts).map((members) => {
    const credited = credit(members);
    return {
      ...resolveFinding(members),
      last: credited[credited.length - 1].src,
      module: members.find((m) => m.module)?.module || null,
      repo: (members.find((m) => m.repo) || {}).repo || null,
      hasRealCode: credited.some((m) => !m.isAnswerKey),
      hasAnswerKey: credited.some((m) => m.isAnswerKey),
    };
  });
}

/**
 * ADR-034 §3 per-repository sampling cap: when findings carry per-row `repo`
 * provenance, credit at most MAX_PER_REPO true positives per repository so one
 * repetitive codebase cannot single-handedly reach proven standing. False
 * positives and unsure judgements are never dropped.
 */
function applyRepoSampling(findings) {
  const hasRepoProvenance = findings.some((f) => Boolean(f.repo));
  if (!hasRepoProvenance) return { kept: findings, hasRepoProvenance: false, distinctRepos: 0, cappedOut: 0 };
  const tpPerRepo = new Map();
  const repos = new Set();
  const kept = [];
  let cappedOut = 0;
  for (const f of findings) {
    if (f.repo) repos.add(f.repo);
    const isTp = f.cls === 'real' || f.cls === 'acceptable';
    if (isTp && f.repo) {
      const seen = tpPerRepo.get(f.repo) || 0;
      if (seen >= MAX_PER_REPO) { cappedOut += 1; continue; }
      tpPerRepo.set(f.repo, seen + 1);
    }
    kept.push(f);
  }
  return { kept, hasRepoProvenance: true, distinctRepos: repos.size, cappedOut };
}

/**
 * ADR-034 §3 & §7 promotion guards: synthetic answer-key evidence cannot
 * promote a rule to `proven` without >= minJudged agreeing real-code findings,
 * and repo-attributed evidence must span at least max(12, ceil(tp / 5)) repos.
 */
function promotionCaps(findings, sampling, { minJudged, warningBound, lowerBoundOf }) {
  const capNotes = [];
  if (findings.some((f) => f.hasAnswerKey && !f.hasRealCode)) {
    const real = findings.filter((f) => f.hasRealCode);
    const realTp = real.filter((f) => f.cls === 'real' || f.cls === 'acceptable').length;
    const realBound = lowerBoundOf(realTp, real.length);
    if (real.length < minJudged || realBound === null || realBound < warningBound) {
      capNotes.push(`capped at warning: answer-key evidence requires >= ${minJudged} agreeing real-code findings (ADR-034 §7)`);
    }
  }
  if (sampling.hasRepoProvenance) {
    const repoTp = findings.filter((f) => Boolean(f.repo) && (f.cls === 'real' || f.cls === 'acceptable')).length;
    const needed = minDistinctRepos(repoTp);
    if (repoTp >= minJudged && sampling.distinctRepos < needed) {
      capNotes.push(`capped at warning: ${sampling.distinctRepos} distinct repositories, needs at least ${needed} (ADR-034 §3)`);
    }
  }
  return { capAtWarning: capNotes.length > 0, capNotes };
}

module.exports = {
  MAX_PER_REPO, MIN_DISTINCT_REPOS, CLOPPER_PEARSON_ALPHA, minDistinctRepos, clopperPearsonLowerBound,
  verdictKeys, bySourceOrder, VERDICT_CLASS, clusterRows, resolveFinding, resolveRows,
  applyRepoSampling, promotionCaps,
};
