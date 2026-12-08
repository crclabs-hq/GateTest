#!/usr/bin/env node
'use strict';
/** ADR-025 Stage 3 read-only shadow precision aggregator (GT-F.223). Demote-only; never edits rule-standing.json. */
const [fs, path] = ['node:fs', 'node:path'].map(require);
const ROOT = path.join(__dirname, '..');
const { aggregateFieldPrecision } = require(path.join(ROOT, 'src', 'core', 'finding-labels-standing'));
const { DEFAULT_LEDGER_PATH, PROVEN_BOUND, protectedFamilyFor, wilsonLowerBound } = require(path.join(ROOT, 'src', 'core', 'rule-standing'));
const { evidenceWeight, knownMarker, parseNearby } = require(path.join(ROOT, 'src', 'core', 'finding-labels-contract'));
const { FINDING_ID_RE } = require(path.join(ROOT, 'src', 'core', 'finding-label-id'));
const [MAX_BATCH, REPO_RE, SHA_RE, RULE_ID_RE] = [500, /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}$/, /^[0-9a-f]{40}$/, /^\S{1,200}$/];
const SHIPPED_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const PROTECTED_PREFIX_FAMILY = Object.freeze({
  secrets: 'secrets', secretrotation: 'secrets', dependencies: 'supply-chain', sbom: 'supply-chain', 'supply-chain': 'supply-chain',
  crossfiletaint: 'injection', livesqlinjection: 'injection', livexss: 'injection', livepathtraversal: 'injection', promptsafety: 'injection',
  sqli: 'injection', xss: 'injection', injection: 'injection', ssrf: 'injection',
});
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const round4 = (n) => (n === null ? null : Math.round(n * 10000) / 10000);
const sortKeysDeep = (v) => (v === null || typeof v !== 'object' ? v : Array.isArray(v) ? v.map(sortKeysDeep) : Object.fromEntries(Object.keys(v).sort(cmpStr).filter((k) => v[k] !== undefined).map((k) => [k, sortKeysDeep(v[k])])));
const resolveProtectedFamily = ({ ruleId, module, cls }) => {
  const lead = String(ruleId || '').split(':')[0].trim().toLowerCase();
  return protectedFamilyFor({ module, rule: ruleId, cls }) || (Object.prototype.hasOwnProperty.call(PROTECTED_PREFIX_FAMILY, lead) ? PROTECTED_PREFIX_FAMILY[lead] : null);
};
const isAllowedEvidence = (ev, v) => typeof ev === 'string' && Boolean(ev) && (v === 'tp' ? (ev === 'fix-touched-line' || parseNearby(ev) !== null) : v === 'fp' && (ev === 'gatetestignore' || ev === 'error-ok' || (ev.startsWith('inline-marker:') && knownMarker(ev.slice('inline-marker:'.length)))));

function parseCommonArgs(argv, { allowPrecisionFlags = true, extra = {} } = {}) {
  const opts = { input: null, fromDb: false, standing: DEFAULT_LEDGER_PATH, out: null, json: false, windowDays: 90, limit: 50000, maxPerRepo: 5 };
  const intFlags = { '--window-days': ['windowDays', 1, 365], '--limit': ['limit', 1, 100000], '--max-per-repo': ['maxPerRepo', 1, 10000] };
  if (allowPrecisionFlags) { opts.minSample = 10; opts.minDistinctOrgs = 5; intFlags['--min-sample'] = ['minSample', 1, 100000]; intFlags['--min-distinct-orgs'] = ['minDistinctOrgs', 1, 10000]; }
  for (const [k, d] of Object.entries(extra)) { opts[k] = d.default; intFlags[d.flag] = [k, d.min, d.max]; }
  const strFlags = { '--input': 'input', '--standing': 'standing', '--out': 'out' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--from-db') opts.fromDb = true;
    else if (a === '--json') opts.json = true;
    else if (Object.prototype.hasOwnProperty.call(strFlags, a)) {
      if (i + 1 >= argv.length || !argv[i + 1]) return { ok: false, reason: `missing_value:${a}` };
      opts[strFlags[a]] = path.resolve(argv[++i]);
    } else if (Object.prototype.hasOwnProperty.call(intFlags, a)) {
      const [key, min, max] = intFlags[a];
      const n = /^-?\d+$/.test(String(argv[++i] ?? '')) ? Number(argv[i]) : NaN;
      if (!Number.isInteger(n) || n < min || n > max) return { ok: false, reason: `invalid_${key}` };
      opts[key] = n;
    } else return { ok: false, reason: `unknown_flag:${a}` };
  }
  if (opts.input && opts.fromDb) return { ok: false, reason: 'conflicting_sources' };
  return opts.input || opts.fromDb ? { ok: true, opts } : { ok: false, reason: 'missing_source' };
}
const readJsonChecked = (filePath, tag) => { try { return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) }; } catch (err) { return { ok: false, reason: `${tag}_unreadable:${err && err.code ? err.code : 'invalid_json'}` }; } };
function loadStandingMap(standingPath) {
  const res = readJsonChecked(standingPath, 'standing');
  if (!res.ok) return res;
  if (!res.data || !Array.isArray(res.data.rules)) return { ok: false, reason: 'standing_invalid_schema' };
  return { ok: true, byRule: new Map(res.data.rules.map((r) => [r.ruleId, r])), counts: res.data.counts || null, rulesLoaded: res.data.rules.length };
}
async function loadLabelRows(opts, env = process.env) {
  if (opts.input) {
    const res = readJsonChecked(opts.input, 'input');
    if (!res.ok) return res;
    const d = res.data;
    const rows = Array.isArray(d) ? d : (d && (Array.isArray(d.rows) ? d.rows : (Array.isArray(d.labels) ? d.labels : null)));
    return rows ? { ok: true, rows } : { ok: false, reason: 'input_invalid_schema' };
  }
  if (!env.DATABASE_URL) return { ok: false, reason: 'missing_database_url' };
  const [{ createSql, closePools }, { listLabelsForShadowAggregation }, { publicSchemaReason }] = ['db-driver', 'finding-labels-store', 'migrate/require-schema'].map((m) => require(path.join(ROOT, 'website', 'app', 'lib', m)));
  try {
    const res = await listLabelsForShadowAggregation(createSql(env.DATABASE_URL, {}, env), { windowDays: opts.windowDays, limit: opts.limit });
    return res.truncated ? { ok: false, reason: 'label_window_truncated' } : { ok: true, rows: res.rows };
  } catch (err) { return err && err.code === 'schema_not_checked' ? { ok: false, reason: 'schema_not_checked', detail: publicSchemaReason(err) } : { ok: false, reason: 'db_query_failed' }; }
  finally { await closePools(); }
}

function normalizeAndBridgeRows(rawRows, standingByRule = new Map(), maxPerRepo = 5) {
  if (!Array.isArray(rawRows)) return { ok: false, reason: 'rows_not_array' };
  if (!Number.isInteger(maxPerRepo) || maxPerRepo < 1) return { ok: false, reason: 'invalid_maxPerRepo' };
  const parsed = [];
  for (const r of rawRows) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, reason: 'invalid_row_shape' };
    const [ruleId, repoLower, evidence, verdict, trusted, mergeSha] = [String(r.ruleId ?? r.rule ?? '').trim(), String(r.repository ?? r.repo ?? '').trim().toLowerCase(), typeof r.evidence === 'string' ? r.evidence.trim() : '', r.label ?? r.verdict, r.trusted !== false, String(r.mergeSha || '0'.repeat(40)).toLowerCase()];
    if (typeof r.findingId !== 'string' || !FINDING_ID_RE.test(r.findingId) || !RULE_ID_RE.test(ruleId) || !REPO_RE.test(repoLower) || !SHA_RE.test(mergeSha)) return { ok: false, reason: 'invalid_row_fields' };
    if (!isAllowedEvidence(evidence, verdict)) return { ok: false, reason: 'invalid_evidence' };
    const hasW = r.weight !== undefined && r.weight !== null;
    if (hasW && (typeof r.weight !== 'number' || !Number.isFinite(r.weight) || r.weight < 0 || r.weight > 1)) return { ok: false, reason: 'invalid_weight' };
    const [weight, st] = [hasW ? r.weight : evidenceWeight(evidence, trusted), standingByRule.get(ruleId)];
    const orgId = (String(r.orgId ?? '').trim() || String(r.tenant ?? '').trim() || repoLower.split('/')[0] || '').toLowerCase();
    parsed.push({ findingId: r.findingId, ruleId, module: r.moduleId || r.module || (st && st.module) || null, cls: r.cls || null, repoLower, orgId, mergeSha, verdict, evidence, trusted, weight });
  }
  parsed.sort((a, b) => cmpStr(a.ruleId, b.ruleId) || cmpStr(a.repoLower, b.repoLower) || cmpStr(a.findingId, b.findingId)
    || cmpStr(a.verdict === 'tp' ? '0' : '1', b.verdict === 'tp' ? '0' : '1') || (b.weight - a.weight) || cmpStr(a.evidence, b.evidence)
    || cmpStr(a.mergeSha, b.mergeSha) || cmpStr(a.orgId, b.orgId) || cmpStr(a.trusted ? '1' : '0', b.trusted ? '1' : '0')
    || cmpStr(String(a.module || ''), String(b.module || '')) || cmpStr(String(a.cls || ''), String(b.cls || '')));
  const tpFindings = new Set(parsed.filter((r) => r.verdict === 'tp' && r.weight > 0).map((r) => r.findingId));
  const [seenTp, seenFp, capCounts, cappedByRule, keptRows, groups, batches] = [new Set(), new Set(), new Map(), new Map(), [], new Map(), []];
  let cappedTotal = 0;
  for (const r of parsed) {
    if (tpFindings.has(r.findingId)) { if (r.verdict !== 'tp' || seenTp.has(r.findingId)) continue; seenTp.add(r.findingId); }
    else { const dk = `${r.findingId}\u0000${r.evidence}`; if (seenFp.has(dk)) continue; seenFp.add(dk); }
    const [ck, prev] = [`${r.repoLower}\u0000${r.ruleId}`, capCounts.get(`${r.repoLower}\u0000${r.ruleId}`) || 0];
    if (prev >= maxPerRepo) { cappedTotal += 1; cappedByRule.set(r.ruleId, (cappedByRule.get(r.ruleId) || 0) + 1); continue; }
    capCounts.set(ck, prev + 1); keptRows.push(r);
    const gk = `${r.ruleId}\u0000${r.repoLower}\u0000${r.mergeSha}`;
    if (!groups.has(gk)) groups.set(gk, { repo: r.repoLower, mergeSha: r.mergeSha, labels: [] });
    groups.get(gk).labels.push(r);
  }
  for (const g of groups.values()) {
    for (let i = 0; i < g.labels.length; i += MAX_BATCH) {
      batches.push({ repo: g.repo, prNumber: 1, mergeSha: g.mergeSha, labels: g.labels.slice(i, i + MAX_BATCH).map(({ findingId, ruleId, verdict, evidence, orgId, module, cls }) => ({ findingId, ruleId, verdict, evidence, orgId, ...(module ? { module } : {}), ...(cls ? { cls } : {}) })) });
    }
  }
  return { ok: true, totalLabels: parsed.length, rows: keptRows, cappedByRule, cappedTotal, batches };
}

function buildShadowPrecisionReport(rawRows, opts = {}) {
  const [standingByRule, maxPerRepo, minSample, minDistinctOrgs, wilsonBar] = [opts.standingByRule || new Map(), opts.maxPerRepo ?? 5, opts.minSample ?? 10, opts.minDistinctOrgs ?? 5, opts.wilsonBar ?? PROVEN_BOUND];
  const bridged = normalizeAndBridgeRows(rawRows, standingByRule, maxPerRepo);
  if (!bridged.ok) return { status: 'not_checked', reason: bridged.reason };
  const agg = aggregateFieldPrecision(bridged.batches, { minSample, minDistinctOrgs, wilsonBar, maxPerRepoPerRule: maxPerRepo, protectedHumanQueueOnly: true });
  if (agg.status !== 'ok') return { status: 'not_checked', reason: agg.reason };
  const byRule = new Map();
  let untrustedLabels = 0;
  for (const r of bridged.rows) {
    if (!byRule.has(r.ruleId)) byRule.set(r.ruleId, { wTp: 0, wFp: 0, untrusted: 0, weightedOrgs: new Set(), module: r.module, cls: r.cls });
    const acc = byRule.get(r.ruleId);
    if (r.weight > 0) { if (r.verdict === 'tp') acc.wTp += r.weight; else if (r.verdict === 'fp') acc.wFp += r.weight; acc.weightedOrgs.add(r.orgId); }
    if (!r.trusted) { acc.untrusted += 1; untrustedLabels += 1; }
    if (!acc.module && r.module) acc.module = r.module;
    if (!acc.cls && r.cls) acc.cls = r.cls;
  }
  const rules = agg.rules.map((r) => {
    const [st, w] = [standingByRule.get(r.ruleId), byRule.get(r.ruleId) || { wTp: 0, wFp: 0, untrusted: 0, weightedOrgs: new Set(), module: null, cls: null }];
    const [module, weightedTp, weightedFp, effectiveN, distinctOrgs] = [(st && st.module) || w.module || null, round4(w.wTp), round4(w.wFp), round4(w.wTp + w.wFp), w.weightedOrgs.size];
    const [fieldPrecision, wilsonLower95, protectedFamily] = [effectiveN > 0 ? round4(w.wTp / effectiveN) : null, effectiveN > 0 ? round4(wilsonLowerBound(w.wTp, effectiveN)) : null, resolveProtectedFamily({ ruleId: r.ruleId, module, cls: w.cls })];
    let [action, recommendedStanding, reason] = ['no_change', null, 'precision_meets_bar_demote_only'];
    if (weightedFp === 0 && r.unsure === 0) reason = 'no_false_positives_demote_only';
    else if (effectiveN < minSample) reason = 'weighted_sample_below_floor';
    else if (wilsonLower95 !== null && wilsonLower95 < wilsonBar) {
      if (protectedFamily) [action, reason] = ['queue_human_review', `protected_family_human_queue_only:${protectedFamily}`];
      else if (distinctOrgs < minDistinctOrgs) [action, reason] = ['hold_org_floor_unmet', `org_floor_unmet(${distinctOrgs}<${minDistinctOrgs})`];
      else [action, recommendedStanding, reason] = ['demote_to_advisory', 'advisory', 'field_precision_below_bar'];
    }
    return { ...r, module, currentStanding: st ? st.standing : 'unknown', distinctOrgs, fieldPrecision, wilsonLower95, effectiveN, weightedTp, weightedFp, weightedTotal: effectiveN, untrustedLabels: w.untrusted, cappedLabels: bridged.cappedByRule.get(r.ruleId) || 0, protectedFamily, demotionFloor: protectedFamily ? 'warning' : 'advisory', action, recommendedStanding, reason };
  }).sort((a, b) => cmpStr(a.ruleId, b.ruleId));
  const [shadowDemotionCandidates, humanReviewQueue] = [rules.filter((r) => r.action === 'demote_to_advisory' && !r.protectedFamily), rules.filter((r) => r.action === 'queue_human_review')];
  return {
    schemaVersion: 1, status: 'ok', mode: 'shadow', readOnly: true, demoteOnly: true, windowDays: opts.windowDays ?? 90,
    standing: { rulesLoaded: opts.standingRulesLoaded ?? standingByRule.size, counts: opts.standingCounts || null },
    thresholds: { minSample, minDistinctOrgs, wilsonBar, maxPerRepo, protectedHumanQueueOnly: true },
    summary: { totalRules: rules.length, totalLabels: bridged.totalLabels, keptLabels: bridged.rows.length, cappedLabels: bridged.cappedTotal, untrustedLabels, shadowDemotionCandidates: shadowDemotionCandidates.length, humanReviewCount: humanReviewQueue.length, heldOrgFloor: rules.filter((r) => r.action === 'hold_org_floor_unmet').length },
    shadowDemotionCandidates, humanReviewQueue, rules,
  };
}

function canonicalPath(p) {
  let cur = path.resolve(p); const tail = [];
  while (!fs.existsSync(cur)) { const parent = path.dirname(cur); if (parent === cur) return path.join(cur, ...tail); tail.unshift(path.basename(cur)); cur = parent; }
  return path.join(fs.realpathSync(cur), ...tail);
}
const isSymlinkPath = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch (err) { return !(err && err.code === 'ENOENT'); } };
function writeOrPrint(payload, opts) {
  if (opts.out) {
    if (isSymlinkPath(opts.out)) return { ok: false, reason: 'refusing_symlink_output' };
    try {
      const [target, blocked] = [canonicalPath(opts.out), [DEFAULT_LEDGER_PATH, SHIPPED_LEDGER_PATH, opts.standing].filter(Boolean).map(canonicalPath)];
      if (blocked.includes(target)) return { ok: false, reason: 'refusing_to_modify_standing_ledger' };
    } catch (err) { return { ok: false, reason: 'write_failed', detail: err && err.code ? err.code : 'io_error' }; }
  }
  const text = `${JSON.stringify(sortKeysDeep(payload), null, 2)}\n`;
  if (opts.out) {
    try { fs.mkdirSync(path.dirname(opts.out), { recursive: true }); fs.writeFileSync(opts.out, text); } catch (err) { return { ok: false, reason: 'write_failed', detail: err && err.code ? err.code : 'io_error' }; }
  }
  if (opts.json || !opts.out) process.stdout.write(text);
  return { ok: true, text };
}
const failNotChecked = (reason, detail) => { process.stderr.write(`${JSON.stringify(sortKeysDeep({ status: 'not_checked', reason, ...(detail ? { detail } : {}) }))}\n`); return 2; };
async function main(argv, env = process.env) {
  const parsed = parseCommonArgs(argv);
  if (!parsed.ok) return failNotChecked(parsed.reason);
  const st = loadStandingMap(parsed.opts.standing);
  if (!st.ok) return failNotChecked(st.reason);
  const loaded = await loadLabelRows(parsed.opts, env);
  if (!loaded.ok) return failNotChecked(loaded.reason, loaded.detail);
  const report = buildShadowPrecisionReport(loaded.rows, { ...parsed.opts, standingByRule: st.byRule, standingCounts: st.counts, standingRulesLoaded: st.rulesLoaded });
  if (report.status !== 'ok') return failNotChecked(report.reason);
  const written = writeOrPrint(report, parsed.opts);
  return written.ok ? 0 : failNotChecked(written.reason, written.detail);
}
if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c), () => process.exit(failNotChecked('unexpected_error')));
module.exports = { parseCommonArgs, loadStandingMap, loadLabelRows, normalizeAndBridgeRows, buildShadowPrecisionReport, resolveProtectedFamily, writeOrPrint, failNotChecked, sortKeysDeep, cmpStr, round4, main };
