'use strict';

const DEFAULT_GATE_ID = 'merge-gate';
const isNonNegFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function notCheckedPlan(reason) {
  return {
    status: 'NOT CHECKED', reason, jobs: [], shards: [], shardStats: null,
    sequentialMs: 0, criticalPathMs: 0, criticalPath: [], speedupRatio: 0, maxParallelism: 0, validation: null,
  };
}

function normalizeTestTimings(testTimings) {
  if (!Array.isArray(testTimings) || testTimings.length === 0) return { ok: false, reason: 'testTimings must be a non-empty array' };
  const seen = new Set();
  const items = [];
  for (let i = 0; i < testTimings.length; i += 1) {
    const entry = testTimings[i];
    if (!entry || typeof entry !== 'object') return { ok: false, reason: `testTimings[${i}] must be an object` };
    const file = typeof entry.file === 'string' ? entry.file.trim() : '';
    const ms = entry.ms !== undefined ? entry.ms : entry.durationMs;
    if (!file) return { ok: false, reason: `testTimings[${i}].file must be a non-empty string` };
    if (!isNonNegFinite(ms)) return { ok: false, reason: `testTimings[${i}].ms must be a non-negative finite number` };
    if (seen.has(file)) return { ok: false, reason: `duplicate test timing for "${file}"` };
    seen.add(file);
    items.push({ file, ms });
  }
  return { ok: true, items };
}

function normalizeHeavyLanes(heavyLanes) {
  if (!Array.isArray(heavyLanes)) return { ok: false, reason: 'heavyLanes must be an array' };
  const lanes = [];
  for (let i = 0; i < heavyLanes.length; i += 1) {
    const lane = heavyLanes[i];
    if (!lane || typeof lane !== 'object') return { ok: false, reason: `heavyLanes[${i}] must be an object` };
    const id = typeof lane.id === 'string' ? lane.id.trim() : '';
    const estimatedMs = lane.estimatedMs !== undefined ? lane.estimatedMs : lane.ms;
    const needs = lane.needs === undefined ? [] : lane.needs;
    if (!id) return { ok: false, reason: `heavyLanes[${i}].id must be a non-empty string` };
    if (!isNonNegFinite(estimatedMs)) return { ok: false, reason: `heavyLanes[${i}].estimatedMs must be a non-negative finite number` };
    if (!Array.isArray(needs) || needs.some((d) => typeof d !== 'string' || !d.trim())) {
      return { ok: false, reason: `heavyLanes[${i}].needs must be an array of non-empty strings` };
    }
    lanes.push({ id, needs: needs.map((d) => d.trim()), estimatedMs });
  }
  return { ok: true, lanes };
}

function packTestShardsLpt(items, shardCount) {
  const sorted = items.slice().sort((a, b) => (b.ms - a.ms) || cmpStr(a.file, b.file));
  const count = Math.min(shardCount, sorted.length);
  const shards = Array.from({ length: count }, (_, idx) => ({
    id: `test-shard-${idx + 1}`, index: idx + 1, files: [], estimatedMs: 0, needs: [],
  }));
  for (const item of sorted) {
    let target = shards[0];
    for (let i = 1; i < shards.length; i += 1) {
      if (shards[i].estimatedMs < target.estimatedMs) target = shards[i];
    }
    target.files.push(item.file);
    target.estimatedMs += item.ms;
  }
  const totals = shards.map((s) => s.estimatedMs);
  const totalMs = totals.reduce((acc, v) => acc + v, 0);
  const minMs = Math.min(...totals);
  const maxMs = Math.max(...totals);
  const avgMs = Number((totalMs / count).toFixed(2));
  return {
    shards,
    stats: { count, minMs, maxMs, avgMs, spreadMs: maxMs - minMs, imbalanceRatio: avgMs > 0 ? Number((maxMs / avgMs).toFixed(3)) : 1 },
  };
}

function collectJobIndex(jobs) {
  const byId = new Map();
  const violations = [];
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    if (!job || typeof job !== 'object') {
      violations.push({ code: 'INVALID_JOB_SPEC', index: i, message: `Job at index ${i} must be an object` });
      continue;
    }
    const id = typeof job.id === 'string' ? job.id.trim() : '';
    const badNeeds = !Array.isArray(job.needs) || job.needs.some((d) => typeof d !== 'string' || !d.trim());
    if (!id || badNeeds || !isNonNegFinite(job.estimatedMs)) {
      violations.push({ code: 'INVALID_JOB_SPEC', jobId: id || null, index: i, message: `Job at index ${i} has invalid spec` });
      continue;
    }
    if (byId.has(id)) {
      violations.push({ code: 'DUPLICATE_JOB_ID', jobId: id, message: `Duplicate job id "${id}"` });
      continue;
    }
    byId.set(id, { id, needs: [...new Set(job.needs.map((d) => d.trim()))], estimatedMs: job.estimatedMs });
  }
  for (const job of byId.values()) {
    for (const dep of job.needs) {
      if (!byId.has(dep)) violations.push({ code: 'UNKNOWN_DEPENDENCY', jobId: job.id, dependency: dep, message: `Job "${job.id}" depends on unknown job "${dep}"` });
    }
  }
  return { byId, violations };
}

function runKahnTopoSort(byId) {
  const dependents = new Map();
  const inDegree = new Map();
  for (const id of byId.keys()) { dependents.set(id, []); inDegree.set(id, 0); }
  for (const job of byId.values()) {
    for (const dep of job.needs) {
      if (!byId.has(dep)) continue;
      dependents.get(dep).push(job.id);
      inDegree.set(job.id, inDegree.get(job.id) + 1);
    }
  }
  const ready = [...byId.keys()].filter((id) => inDegree.get(id) === 0).sort(cmpStr);
  const topoOrder = [];
  while (ready.length > 0) {
    const id = ready.shift();
    topoOrder.push(id);
    for (const nextId of dependents.get(id)) {
      const rem = inDegree.get(nextId) - 1;
      inDegree.set(nextId, rem);
      if (rem === 0) { ready.push(nextId); ready.sort(cmpStr); }
    }
  }
  if (topoOrder.length < byId.size) {
    const cycleNodes = [...byId.keys()].filter((id) => inDegree.get(id) > 0).sort(cmpStr);
    return { hasCycle: true, topoOrder: [], cycleNodes };
  }
  return { hasCycle: false, topoOrder, cycleNodes: [] };
}

function isBetterPath(candId, bestId, bestMs, bestLen) {
  if (bestId === null) return true;
  const dm = bestMs.get(candId) - bestMs.get(bestId);
  if (dm !== 0) return dm > 0;
  const dl = bestLen.get(candId) - bestLen.get(bestId);
  return dl !== 0 ? dl > 0 : cmpStr(candId, bestId) < 0;
}

function computeCriticalPath(byId, topoOrder) {
  const bestMs = new Map();
  const bestLen = new Map();
  const prev = new Map();
  for (const id of topoOrder) {
    const job = byId.get(id);
    let bestPred = null;
    for (const dep of job.needs) {
      if (bestMs.has(dep) && isBetterPath(dep, bestPred, bestMs, bestLen)) bestPred = dep;
    }
    bestMs.set(id, (bestPred ? bestMs.get(bestPred) : 0) + job.estimatedMs);
    bestLen.set(id, (bestPred ? bestLen.get(bestPred) : 0) + 1);
    prev.set(id, bestPred);
  }
  let endId = null;
  for (const id of topoOrder) if (isBetterPath(id, endId, bestMs, bestLen)) endId = id;
  const criticalPath = [];
  for (let cur = endId; cur !== null; cur = prev.get(cur) || null) criticalPath.push(cur);
  criticalPath.reverse();
  return { criticalPathMs: endId ? bestMs.get(endId) : 0, criticalPath };
}

function findOrphanJobs(byId, gateId) {
  if (!byId.has(gateId)) return [];
  const reachable = new Set([gateId]);
  const queue = [gateId];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const dep of byId.get(cur).needs) {
      if (byId.has(dep) && !reachable.has(dep)) { reachable.add(dep); queue.push(dep); }
    }
  }
  return [...byId.keys()].filter((id) => !reachable.has(id)).sort(cmpStr);
}

function validateCiJobDag(jobs, options = {}) {
  const gateId = options && typeof options.gateId === 'string' && options.gateId.trim() ? options.gateId.trim() : DEFAULT_GATE_ID;
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return { status: 'NOT CHECKED', topoOrder: [], criticalPathMs: 0, criticalPath: [], violations: [{ code: 'EMPTY_DAG', message: 'CI job DAG is empty or not an array' }] };
  }
  const { byId, violations } = collectJobIndex(jobs);
  if (options && options.requireGate && !byId.has(gateId)) {
    violations.push({ code: 'MISSING_MERGE_GATE', jobId: gateId, message: `Required gate job "${gateId}" is missing` });
  }
  const topo = runKahnTopoSort(byId);
  if (topo.hasCycle) {
    violations.push({ code: 'DEPENDENCY_CYCLE', cycleNodes: topo.cycleNodes, message: `Dependency cycle involving: ${topo.cycleNodes.join(', ')}` });
  }
  for (const orphanId of findOrphanJobs(byId, gateId)) {
    violations.push({ code: 'ORPHAN_JOB', jobId: orphanId, message: `Job "${orphanId}" is bypassed by "${gateId}"` });
  }
  const hasDefect = topo.hasCycle || violations.some((v) => v.code === 'INVALID_JOB_SPEC' || v.code === 'DUPLICATE_JOB_ID' || v.code === 'UNKNOWN_DEPENDENCY');
  const topoOrder = hasDefect ? [] : topo.topoOrder;
  const critical = hasDefect ? { criticalPathMs: 0, criticalPath: [] } : computeCriticalPath(byId, topoOrder);
  return { status: violations.length > 0 ? 'BLOCKED' : 'PASSED', topoOrder, criticalPathMs: critical.criticalPathMs, criticalPath: critical.criticalPath, violations };
}

function computeMaxParallelism(jobs, topoOrder) {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const level = new Map();
  const counts = new Map();
  let maxWidth = 0;
  for (const id of topoOrder) {
    let depth = 0;
    for (const dep of byId.get(id).needs) depth = Math.max(depth, (level.get(dep) || 0) + 1);
    level.set(id, depth);
    const width = (counts.get(depth) || 0) + 1;
    counts.set(depth, width);
    if (width > maxWidth) maxWidth = width;
  }
  return maxWidth;
}

function planParallelCiDag(options) {
  if (!options || typeof options !== 'object') return notCheckedPlan('options must be an object');
  const { testTimings, shardCount = 4, lintMs = 15000, tscMs = 18000, selfScanMs = 75000, heavyLanes = [], mergeGateMs = 0 } = options;
  if (!Number.isInteger(shardCount) || shardCount < 1) return notCheckedPlan('shardCount must be a positive integer');
  if (![lintMs, tscMs, selfScanMs, mergeGateMs].every(isNonNegFinite)) return notCheckedPlan('stage durations must be non-negative finite numbers');
  const timingsNorm = normalizeTestTimings(testTimings);
  if (!timingsNorm.ok) return notCheckedPlan(timingsNorm.reason);
  const lanesNorm = normalizeHeavyLanes(heavyLanes);
  if (!lanesNorm.ok) return notCheckedPlan(lanesNorm.reason);
  const { shards, stats } = packTestShardsLpt(timingsNorm.items, shardCount);
  const upstream = [
    { id: 'lint', needs: [], estimatedMs: lintMs },
    { id: 'typecheck', needs: [], estimatedMs: tscMs },
    { id: 'self-scan', needs: [], estimatedMs: selfScanMs },
    ...shards.map((s) => ({ id: s.id, needs: [], estimatedMs: s.estimatedMs, files: s.files.slice() })),
    ...lanesNorm.lanes,
  ];
  const jobs = [...upstream, { id: DEFAULT_GATE_ID, needs: upstream.map((j) => j.id).filter((id) => id !== DEFAULT_GATE_ID), estimatedMs: mergeGateMs }];
  const validation = validateCiJobDag(jobs, { gateId: DEFAULT_GATE_ID, requireGate: true });
  if (validation.status !== 'PASSED') {
    return {
      status: validation.status, reason: validation.violations.map((v) => v.message).join('; '),
      jobs, shards, shardStats: stats, sequentialMs: 0, criticalPathMs: 0, criticalPath: [], speedupRatio: 0, maxParallelism: 0, validation,
    };
  }
  const sequentialMs = jobs.reduce((sum, j) => sum + j.estimatedMs, 0);
  const criticalPathMs = validation.criticalPathMs;
  const speedupRatio = criticalPathMs > 0 ? Number((sequentialMs / criticalPathMs).toFixed(3)) : (sequentialMs === 0 ? 1 : 0);
  return {
    status: 'PASSED', jobs, shards, shardStats: stats, sequentialMs, criticalPathMs,
    criticalPath: validation.criticalPath, speedupRatio, maxParallelism: computeMaxParallelism(jobs, validation.topoOrder), validation,
  };
}

module.exports = { DEFAULT_GATE_ID, packTestShardsLpt, validateCiJobDag, planParallelCiDag };
