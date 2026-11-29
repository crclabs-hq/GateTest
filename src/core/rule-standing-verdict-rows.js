'use strict';
/**
 * The pure row-resolution helpers of the human-judged verdict fold (moved verbatim out of
 * rule-standing.js, ADR-021): identity keys, union-find clustering, conservative resolution.
 * No I/O, no ledger state.
 */

/**
 * The identities one judged row answers to: its fingerprint, and (repo, file, line, rule).
 * A row may carry both, one or neither; two rows are the same finding when they share ANY
 * key (applyJudgedSources unions them), so a fingerprint present in one file and missing in
 * another still unifies through the location key. Neither key (the estate files carry only
 * an opaque index) means the row is distinct.
 */
function verdictKeys(v, src) {
  const keys = [];
  if (v.fingerprint) keys.push(`fp:${v.rule}\u0000${v.fingerprint}`);
  const repo = v.repo || (src.source || {}).repository;
  if (repo && v.file && v.line !== undefined && v.line !== null) keys.push(`loc:${repo}\u0000${v.file}\u0000${v.line}\u0000${v.rule}`);
  return keys;
}

const judgedOnOf = (src) => String((src.source || {}).judgedOn || '');
/** Total order over sources (date, then id): the one place file order stops mattering. */
const bySourceOrder = (a, b) => {
  const da = judgedOnOf(a), db = judgedOnOf(b);
  if (da !== db) return da < db ? -1 : 1;
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
};
/** real / acceptable are true positives, false-positive and unsure count against the rule; anything else is not rule evidence. */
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
 * one; otherwise any unsure makes it unsure; a true positive stands only when every
 * judgement is true. `acceptable` and `real` are both true; the finding keeps `real` if any row says so.
 */
function resolveFinding(members) {
  const worst = members.reduce((w, m) => (CLASS_RANK[m.cls] > CLASS_RANK[w] ? m.cls : w), members[0].cls);
  const cls = worst === 'real' || worst === 'acceptable' ? (members.some((m) => m.cls === 'real') ? 'real' : 'acceptable') : worst;
  return { cls, conflict: members.some((m) => m.cls === 'fp') && members.some((m) => m.cls === 'real' || m.cls === 'acceptable') };
}

/**
 * One finding per cluster among ALL of a rule's rows, resolved over every judgement in it
 * (an FP or unsure from any file, opted in or not, drags the finding down). `counts(members)`
 * says whether the cluster is evidence at all; `last` is the latest source that judged it
 * among those `credit(members)` returns.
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
    return { ...resolveFinding(members), last: credited[credited.length - 1].src, module: members.find((m) => m.module)?.module || null };
  });
}

module.exports = { verdictKeys, bySourceOrder, VERDICT_CLASS, clusterRows, resolveRows };
