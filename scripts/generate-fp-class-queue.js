#!/usr/bin/env node
'use strict';
/** ADR-025 Stage 3 deterministic false-positive control-pair fix queue generator (GT-F.223). */
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const { buildFalsePositiveFixQueue, classifyEvidence } = require(path.join(ROOT, 'src', 'core', 'finding-labels-standing'));
const { protectedFamilyFor } = require(path.join(ROOT, 'src', 'core', 'rule-standing'));
const { parseCommonArgs, loadStandingMap, loadLabelRows, normalizeAndBridgeRows, writeOrPrint, failNotChecked, cmpStr, round4 } = require('./generate-label-precision');

const EXTRA_FLAGS = {
  minFpCount: { flag: '--min-fp-count', default: 2, min: 1, max: 100000 },
  maxItems: { flag: '--max-items', default: 100, min: 1, max: 1000 },
};

function buildFpClassQueueReport(rawRows, opts = {}) {
  const [standingByRule, minFpCount, maxItems] = [opts.standingByRule || new Map(), opts.minFpCount ?? 2, opts.maxItems ?? 100];
  const bridged = normalizeAndBridgeRows(rawRows, standingByRule);
  if (!bridged.ok) return { status: 'not_checked', reason: bridged.reason };
  const base = buildFalsePositiveFixQueue(bridged.batches, { minFpCount });
  if (base.status !== 'ok') return { status: 'not_checked', reason: base.reason };
  const [seen, groupMeta] = [new Set(), new Map()];
  for (const r of bridged.rows) {
    if (r.verdict !== 'fp') continue;
    const dk = `${r.findingId}\u0000${r.evidence}`;
    if (seen.has(dk)) continue;
    seen.add(dk);
    const key = `${r.ruleId}\u0000${classifyEvidence(r.evidence)}`;
    if (!groupMeta.has(key)) groupMeta.set(key, { orgs: new Set(), weightedFp: 0, untrusted: 0, module: r.module || null, cls: r.cls || null });
    const m = groupMeta.get(key);
    m.orgs.add(r.orgId); m.weightedFp += r.weight;
    if (!r.trusted) m.untrusted += 1;
    if (!m.module && r.module) m.module = r.module;
    if (!m.cls && r.cls) m.cls = r.cls;
  }
  const allItems = base.queue.map((item) => {
    const st = standingByRule.get(item.ruleId);
    const m = groupMeta.get(`${item.ruleId}\u0000${item.evidenceClass}`) || { orgs: new Set(), weightedFp: 0, untrusted: 0, module: null, cls: null };
    const module = (st && st.module) || m.module || null;
    const protectedFamily = protectedFamilyFor({ module, rule: item.ruleId, cls: m.cls });
    return {
      ruleId: item.ruleId, module, currentStanding: st ? st.standing : 'unknown',
      protectedFamily, reviewLane: protectedFamily ? 'human-review-required' : 'control-pair-fix',
      autoDemoteAllowed: !protectedFamily, evidenceClass: item.evidenceClass,
      fpCount: item.fpCount, distinctRepos: item.distinctRepos, distinctOrgs: m.orgs.size,
      weightedFp: round4(m.weightedFp), untrustedLabels: m.untrusted, sampleEvidence: [...item.sampleEvidence].sort(cmpStr),
    };
  }).sort((a, b) => (b.fpCount - a.fpCount) || (b.distinctRepos - a.distinctRepos) || cmpStr(a.ruleId, b.ruleId) || cmpStr(a.evidenceClass, b.evidenceClass));
  const queue = allItems.slice(0, maxItems);
  return {
    schemaVersion: 1, status: 'ok', mode: 'shadow', readOnly: true, windowDays: opts.windowDays ?? 90,
    minFpCount, maxItems, totalMatched: allItems.length, totalQueued: queue.length, truncated: allItems.length > maxItems,
    humanReviewRequired: queue.filter((q) => q.reviewLane === 'human-review-required').length, queue,
  };
}

async function main(argv, env = process.env) {
  const parsed = parseCommonArgs(argv, EXTRA_FLAGS);
  if (!parsed.ok) return failNotChecked(parsed.reason);
  const st = loadStandingMap(parsed.opts.standing);
  if (!st.ok) return failNotChecked(st.reason);
  const loaded = await loadLabelRows(parsed.opts, env);
  if (!loaded.ok) return failNotChecked(loaded.reason, loaded.detail);
  const report = buildFpClassQueueReport(loaded.rows, { ...parsed.opts, standingByRule: st.byRule });
  if (report.status !== 'ok') return failNotChecked(report.reason);
  const written = writeOrPrint(report, parsed.opts);
  return written.ok ? 0 : failNotChecked(written.reason);
}

if (require.main === module) main(process.argv.slice(2)).then((code) => process.exit(code));
module.exports = { buildFpClassQueueReport, main, EXTRA_FLAGS };
