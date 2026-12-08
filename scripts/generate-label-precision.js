#!/usr/bin/env node
'use strict';
/** ADR-025 Stage 3 read-only shadow precision aggregator (GT-F.223). Demote-only; never edits rule-standing.json. */
const [fs, path] = ['node:fs', 'node:path'].map(require);
const ROOT = path.join(__dirname, '..');
const { aggregateFieldPrecision } = require(path.join(ROOT, 'src', 'core', 'finding-labels-standing'));
const { DEFAULT_LEDGER_PATH, PROVEN_BOUND } = require(path.join(ROOT, 'src', 'core', 'rule-standing'));
const { evidenceWeight } = require(path.join(ROOT, 'src', 'core', 'finding-labels-contract'));
const MAX_BATCH = 500;
const SHIPPED_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const round4 = (n) => Math.round(n * 10000) / 10000;
const sortKeysDeep = (v) => (v === null || typeof v !== 'object' ? v : Array.isArray(v) ? v.map(sortKeysDeep) : Object.fromEntries(Object.keys(v).sort(cmpStr).filter((k) => v[k] !== undefined).map((k) => [k, sortKeysDeep(v[k])])));

function parseCommonArgs(argv, extra = {}) {
  const opts = { input: null, fromDb: false, standing: DEFAULT_LEDGER_PATH, out: null, json: false, windowDays: 90, limit: 50000, maxPerRepo: 5, minSample: 10, minDistinctOrgs: 5 };
  const intFlags = { '--window-days': ['windowDays', 1, 365], '--limit': ['limit', 1, 100000], '--max-per-repo': ['maxPerRepo', 1, 10000], '--min-sample': ['minSample', 1, 100000], '--min-distinct-orgs': ['minDistinctOrgs', 1, 10000] };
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
      const raw = argv[++i];
      const n = /^-?\d+$/.test(String(raw ?? '')) ? Number(raw) : NaN;
      if (!Number.isInteger(n) || n < min || n > max) return { ok: false, reason: `invalid_${key}` };
      opts[key] = n;
    } else return { ok: false, reason: `unknown_flag:${a}` };
  }
  if (opts.input && opts.fromDb) return { ok: false, reason: 'conflicting_sources' };
  return opts.input || opts.fromDb ? { ok: true, opts } : { ok: false, reason: 'missing_source' };
}

function readJsonChecked(filePath, tag) {
  try { return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) }; } catch (err) { return { ok: false, reason: `${tag}_unreadable:${err && err.code ? err.code : 'invalid_json'}` }; }
}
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
  try { return { ok: true, rows: await listLabelsForShadowAggregation(createSql(env.DATABASE_URL, {}, env), { windowDays: opts.windowDays, limit: opts.limit }) }; }
  catch (err) { return err && err.code === 'schema_not_checked' ? { ok: false, reason: 'schema_not_checked', detail: publicSchemaReason(err) } : { ok: false, reason: 'db_query_failed' }; }
  finally { await closePools(); }
}

function normalizeAndBridgeRows(rawRows, standingByRule = new Map()) {
  if (!Array.isArray(rawRows)) return { ok: false, reason: 'rows_not_array' };
  const rows = [];
  for (const r of rawRows) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, reason: 'invalid_row_shape' };
    const [ruleId, repo, evidence, trusted] = [r.ruleId ?? r.rule, String(r.repository ?? r.repo ?? '').trim(), typeof r.evidence === 'string' ? r.evidence.trim() : '', r.trusted !== false];
    const st = standingByRule.get(ruleId);
    rows.push({
      findingId: r.findingId, ruleId, module: r.moduleId || r.module || (st && st.module) || null, cls: r.cls || null,
      repo, repoLower: repo.toLowerCase(), orgId: String(r.orgId || r.tenant || repo.split('/')[0] || '').trim().toLowerCase(),
      mergeSha: r.mergeSha || '0'.repeat(40), verdict: r.label ?? r.verdict, evidence, trusted,
      weight: typeof r.weight === 'number' && Number.isFinite(r.weight) && r.weight >= 0 ? r.weight : evidenceWeight(evidence, trusted),
    });
  }
  rows.sort((a, b) => cmpStr(String(a.ruleId || ''), String(b.ruleId || '')) || cmpStr(a.repoLower, b.repoLower)
    || cmpStr(String(a.mergeSha || ''), String(b.mergeSha || '')) || cmpStr(String(a.findingId || ''), String(b.findingId || ''))
    || cmpStr(a.evidence, b.evidence) || cmpStr(String(a.verdict || ''), String(b.verdict || '')) || cmpStr(a.orgId, b.orgId));
  const groups = new Map();
  for (const row of rows) {
    const k = `${row.ruleId}\u0000${row.repo}\u0000${row.mergeSha}`;
    if (!groups.has(k)) groups.set(k, { repo: row.repo, mergeSha: row.mergeSha, labels: [] });
    groups.get(k).labels.push(row);
  }
  const batches = [];
  for (const g of groups.values()) {
    for (let i = 0; i < g.labels.length; i += MAX_BATCH) {
      batches.push({ repo: g.repo, prNumber: 1, mergeSha: g.mergeSha, labels: g.labels.slice(i, i + MAX_BATCH).map(({ findingId, ruleId, verdict, evidence, orgId, module, cls }) => ({ findingId, ruleId, verdict, evidence, orgId, ...(module ? { module } : {}), ...(cls ? { cls } : {}) })) });
    }
  }
  return { ok: true, rows, batches };
}

function buildShadowPrecisionReport(rawRows, opts = {}) {
  const standingByRule = opts.standingByRule || new Map();
  const [maxPerRepo, minSample, minDistinctOrgs, wilsonBar] = [opts.maxPerRepo ?? 5, opts.minSample ?? 10, opts.minDistinctOrgs ?? 5, opts.wilsonBar ?? PROVEN_BOUND];
  const bridged = normalizeAndBridgeRows(rawRows, standingByRule);
  if (!bridged.ok) return { status: 'not_checked', reason: bridged.reason };
  const agg = aggregateFieldPrecision(bridged.batches, { minSample, minDistinctOrgs, wilsonBar, maxPerRepoPerRule: maxPerRepo, protectedHumanQueueOnly: true });
  if (agg.status !== 'ok') return { status: 'not_checked', reason: agg.reason };
  const [seen, capCounts, byRule] = [new Set(), new Map(), new Map()];
  let [keptLabels, cappedLabels, untrustedLabels] = [0, 0, 0];
  for (const r of bridged.rows) {
    const dk = `${r.findingId}\u0000${r.evidence}`;
    if (seen.has(dk)) continue;
    seen.add(dk);
    if (!byRule.has(r.ruleId)) byRule.set(r.ruleId, { wTp: 0, wFp: 0, untrusted: 0, module: r.module || null });
    const [acc, ck] = [byRule.get(r.ruleId), `${r.repoLower}\u0000${r.ruleId}`];
    const prev = capCounts.get(ck) || 0;
    if (prev >= maxPerRepo) { cappedLabels += 1; continue; }
    capCounts.set(ck, prev + 1); keptLabels += 1;
    if (r.verdict === 'tp') acc.wTp += r.weight; else if (r.verdict === 'fp') acc.wFp += r.weight;
    if (!r.trusted) { acc.untrusted += 1; untrustedLabels += 1; }
    if (!acc.module && r.module) acc.module = r.module;
  }
  const rules = agg.rules.map((r) => {
    const [st, w, noNeg] = [standingByRule.get(r.ruleId), byRule.get(r.ruleId) || { wTp: 0, wFp: 0, untrusted: 0, module: null }, r.fp === 0 && r.unsure === 0];
    return {
      ...r, action: noNeg ? 'no_change' : r.action, recommendedStanding: (noNeg || r.recommendedStanding === 'proven') ? null : r.recommendedStanding,
      reason: (noNeg && r.action !== 'no_change') ? 'no_false_positives_demote_only' : r.reason,
      module: (st && st.module) || w.module || null, currentStanding: st ? st.standing : 'unknown',
      weightedTp: round4(w.wTp), weightedFp: round4(w.wFp), weightedTotal: round4(w.wTp + w.wFp), untrustedLabels: w.untrusted,
    };
  }).sort((a, b) => cmpStr(a.ruleId, b.ruleId));
  const [shadowDemotionCandidates, humanReviewQueue] = [rules.filter((r) => r.action === 'demote_to_advisory' && !r.protectedFamily), rules.filter((r) => r.action === 'queue_human_review')];
  return {
    schemaVersion: 1, status: 'ok', mode: 'shadow', readOnly: true, demoteOnly: true, windowDays: opts.windowDays ?? 90,
    standing: { rulesLoaded: opts.standingRulesLoaded ?? standingByRule.size, counts: opts.standingCounts || null },
    thresholds: { minSample, minDistinctOrgs, wilsonBar, maxPerRepo, protectedHumanQueueOnly: true },
    summary: { totalRules: rules.length, totalLabels: bridged.rows.length, keptLabels, cappedLabels, untrustedLabels, shadowDemotionCandidates: shadowDemotionCandidates.length, humanReviewCount: humanReviewQueue.length, heldOrgFloor: rules.filter((r) => r.action === 'hold_org_floor_unmet').length },
    shadowDemotionCandidates, humanReviewQueue, rules,
  };
}

function writeOrPrint(payload, opts) {
  const blocked = [DEFAULT_LEDGER_PATH, SHIPPED_LEDGER_PATH, opts.standing].filter(Boolean).map((p) => path.resolve(p));
  if (opts.out && blocked.includes(path.resolve(opts.out))) return { ok: false, reason: 'refusing_to_modify_standing_ledger' };
  const text = `${JSON.stringify(sortKeysDeep(payload), null, 2)}\n`;
  if (opts.out) { fs.mkdirSync(path.dirname(opts.out), { recursive: true }); fs.writeFileSync(opts.out, text); }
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
  return written.ok ? 0 : failNotChecked(written.reason);
}
if (require.main === module) main(process.argv.slice(2)).then((code) => process.exit(code));
module.exports = { parseCommonArgs, loadStandingMap, loadLabelRows, normalizeAndBridgeRows, buildShadowPrecisionReport, writeOrPrint, failNotChecked, sortKeysDeep, cmpStr, round4, main };
