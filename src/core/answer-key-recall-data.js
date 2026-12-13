'use strict';
/** Canonical Answer-Key Recall builder, disk loader, and honesty auditor (GT-F.323, ADR-034 §7). */

const fs = require('fs'); const path = require('path');
const ANSWER_KEY_SOURCE = 'scripts/generate-answer-key-recall.js';
const ANSWER_KEY_METHOD_NOTE = 'Measured on pinned external answer-key benchmarks fetched into a lab cache outside this repository (never vendored). Each row reports caught true positives out of total vulnerable cases, scored recall on mapped CWEs, and unmapped NOT CHECKED counts with measurement date and engine version. Weak and zero recall figures remain visible while true; synthetic suites never grant blocking standing (ADR-034).';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/; const RESULTS_FILE_RE = /^results-(\d{4}-\d{2}-\d{2})\.json$/;
const DATASET_ORDER = Object.freeze(['realvuln-v3', 'owasp-benchmark-java', 'owasp-benchmark-python', 'juice-shop-codefixes']);
const LANG_MAP = Object.freeze({ java: 'Java', python: 'Python', typescript: 'TypeScript', javascript: 'JavaScript', go: 'Go', rust: 'Rust', php: 'PHP' });
const EXT_LANG = Object.freeze({ '.java': 'Java', '.py': 'Python', '.ts': 'TypeScript', '.tsx': 'TypeScript', '.js': 'JavaScript', '.jsx': 'JavaScript' });

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isUnit = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const round4 = (x) => (x === null || x === undefined ? null : Math.round(x * 10000) / 10000);
const isIsoDate = (v) => typeof v === 'string' && ISO_DATE_RE.test(v.trim());
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const trimStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

const notCheckedRecall = (reason, methodNote = ANSWER_KEY_METHOD_NOTE) => ({
  schemaVersion: 1, status: 'NOT CHECKED', source: ANSWER_KEY_SOURCE, reason,
  generatedAt: null, methodNote, caveat: null, totals: null, datasets: [], classes: [],
});

function inferLanguage(ds, manifestEntry) {
  const src = manifestEntry || ds;
  if (src && isObj(src.languages)) {
    const langs = Object.keys(src.languages).map((k) => LANG_MAP[k.toLowerCase()] || k).sort(cmp);
    if (langs.length) return langs.join(', ');
  }
  if (Array.isArray(ds.targets) && ds.targets.length) {
    const langs = [...new Set(ds.targets.map((t) => trimStr(t && t.language)).filter(Boolean).map((l) => LANG_MAP[l.toLowerCase()] || l))].sort(cmp);
    if (langs.length) return langs.join(', ');
  }
  const ext = (trimStr(src && src.extension) || '').toLowerCase();
  if (EXT_LANG[ext]) return EXT_LANG[ext];
  const id = String(ds.id || '').toLowerCase();
  return id.includes('java') ? 'Java' : id.includes('python') ? 'Python' : id.includes('juice-shop') ? 'TypeScript' : 'Multi-language';
}

const makeNotCheckedRow = (id, title, language, url, sha, date, engineVersion, matcher, statusNote) => ({
  id, title, language, url, sha, date, engineVersion, status: 'NOT CHECKED', trusted: false,
  caught: null, missed: null, scoredVulnerable: null, notCheckedVulnerable: null, totalVulnerable: null,
  falsePositives: null, scoredRecall: null, overallRecall: null, precision: null, matcher, statusNote,
});

function normalizeDatasetRow(raw, meta, manifestEntry) {
  const id = isObj(raw) ? trimStr(raw.id) : null;
  if (!id) return { ok: false, reason: 'Answer-key dataset entry is missing a valid id.' };
  const title = trimStr(raw.title) || trimStr(manifestEntry && manifestEntry.title) || id;
  const url = trimStr(raw.url) || trimStr(manifestEntry && manifestEntry.url);
  const sha = trimStr(raw.sha) || trimStr(manifestEntry && manifestEntry.sha);
  const language = inferLanguage(raw, manifestEntry);
  const date = isIsoDate(meta.date) ? meta.date.trim() : null;
  const engineVersion = trimStr(meta.engine);
  const matcher = trimStr(raw.matcher) || 'file + CWE';
  if (raw.status !== 'scored' || raw.trusted === false) {
    return { ok: true, cwes: [], row: makeNotCheckedRow(id, title, language, url, sha, date, engineVersion, matcher, raw.trusted === false ? 'Control check failed; score withheld as NOT CHECKED.' : 'Dataset was not scored on this run.') };
  }
  if (!date || !isObj(raw.totals)) return { ok: false, reason: `Scored dataset "${id}" is missing measurement date or totals.` };
  const { tp: caught, fn: missed, fp = 0, notCheckedVulnerable: ncVuln = 0 } = raw.totals;
  if (!isInt(caught) || !isInt(missed) || !isInt(fp) || !isInt(ncVuln)) return { ok: false, reason: `Scored dataset "${id}" has invalid counts.` };
  const scoredVulnerable = caught + missed;
  const totalVulnerable = isInt(raw.vulnerableItems) ? raw.vulnerableItems : scoredVulnerable + ncVuln;
  if (totalVulnerable !== scoredVulnerable + ncVuln) return { ok: false, reason: `Scored dataset "${id}" has inconsistent vulnerableItems.` };
  return { ok: true, cwes: Array.isArray(raw.cwes) ? raw.cwes : [], row: { id, title, language, url, sha, date, engineVersion, status: 'scored', trusted: raw.trusted !== false, caught, missed, scoredVulnerable, notCheckedVulnerable: ncVuln, totalVulnerable, falsePositives: fp, scoredRecall: scoredVulnerable > 0 ? round4(caught / scoredVulnerable) : null, overallRecall: totalVulnerable > 0 ? round4(caught / totalVulnerable) : null, precision: caught + fp > 0 ? round4(caught / (caught + fp)) : null, matcher, statusNote: null } };
}

function buildClassRows(scoredCweLists) {
  const byCwe = new Map();
  for (const { datasetId, cwes } of scoredCweLists) {
    for (const c of cwes) {
      const code = isObj(c) && (typeof c.cwe === 'string' || typeof c.cwe === 'number') ? String(c.cwe).trim() : '';
      if (!code) continue;
      const e = byCwe.get(code) || { cwe: code, name: null, scored: false, caught: 0, missed: 0, nc: 0, datasets: new Set() };
      if (!e.name) e.name = trimStr(c.name);
      e.datasets.add(datasetId);
      const vuln = isInt(c.vulnerableItems) ? c.vulnerableItems : (isInt(c.items) ? c.items : 0);
      if (c.status === 'scored' && isInt(c.tp) && isInt(c.fn)) { e.scored = true; e.caught += c.tp; e.missed += c.fn; }
      else e.nc += vuln;
      byCwe.set(code, e);
    }
  }
  const rows = []; let otherCount = 0; let otherVuln = 0; const otherDs = new Set();
  for (const e of byCwe.values()) {
    if (e.scored) {
      const sv = e.caught + e.missed;
      rows.push({ cwe: `CWE-${e.cwe}`, name: e.name || `CWE-${e.cwe}`, status: 'scored', caught: e.caught, missed: e.missed, scoredVulnerable: sv, notCheckedVulnerable: e.nc, recall: sv > 0 ? round4(e.caught / sv) : null, datasetCount: e.datasets.size, coverageNote: null });
    } else if (e.name) {
      rows.push({ cwe: `CWE-${e.cwe}`, name: e.name, status: 'NOT CHECKED', caught: null, missed: null, scoredVulnerable: 0, notCheckedVulnerable: e.nc, recall: null, datasetCount: e.datasets.size, coverageNote: 'No GateTest rule maps to this CWE' });
    } else { otherCount += 1; otherVuln += e.nc; e.datasets.forEach((d) => otherDs.add(d)); }
  }
  rows.sort((a, b) => (a.status === 'scored' ? 0 : 1) - (b.status === 'scored' ? 0 : 1)
    || (a.status === 'scored' ? ((b.recall ?? -1) - (a.recall ?? -1) || b.scoredVulnerable - a.scoredVulnerable) : b.notCheckedVulnerable - a.notCheckedVulnerable)
    || cmp(a.cwe, b.cwe));
  if (otherCount > 0) rows.push({ cwe: `${otherCount} other CWEs`, name: 'Unmapped vulnerability classes', status: 'NOT CHECKED', caught: null, missed: null, scoredVulnerable: 0, notCheckedVulnerable: otherVuln, recall: null, datasetCount: otherDs.size, coverageNote: 'No GateTest rule maps to these CWEs' });
  return rows;
}

function buildAnswerKeyRecallData(resultDocs, options = {}) {
  const opts = isObj(options) ? options : {};
  const methodNote = trimStr(opts.methodNote) || ANSWER_KEY_METHOD_NOTE;
  const docs = Array.isArray(resultDocs) ? resultDocs : (isObj(resultDocs) ? [resultDocs] : null);
  if (!docs || !docs.length) return notCheckedRecall('Answer-key benchmark results are missing.', methodNote);
  const manifestById = new Map();
  if (isObj(opts.datasetsManifest) && Array.isArray(opts.datasetsManifest.datasets)) {
    for (const d of opts.datasetsManifest.datasets) { const id = isObj(d) ? trimStr(d.id) : null; if (id) manifestById.set(id, d); }
  }
  const ordered = docs.slice().sort((a, b) => cmp(trimStr(a && a.date) || '', trimStr(b && b.date) || '') || cmp(trimStr(a && a.generatedAt) || '', trimStr(b && b.generatedAt) || ''));
  const latest = new Map(); let latestGeneratedAt = null; let caveat = trimStr(opts.caveat);
  for (const doc of ordered) {
    if (!isObj(doc) || !Array.isArray(doc.datasets)) return notCheckedRecall('Answer-key benchmark results payload is corrupt.', methodNote);
    const g = trimStr(doc.generatedAt);
    if (g && (latestGeneratedAt === null || g > latestGeneratedAt)) latestGeneratedAt = g;
    if (!caveat) caveat = trimStr(doc.caveat);
    for (const ds of doc.datasets) {
      const norm = normalizeDatasetRow(ds, { date: doc.date, engine: doc.engine }, isObj(ds) ? manifestById.get(trimStr(ds.id)) : null);
      if (!norm.ok) return notCheckedRecall(norm.reason, methodNote);
      latest.set(norm.row.id, norm);
    }
  }
  for (const [id, e] of manifestById.entries()) {
    if (!latest.has(id)) latest.set(id, { ok: true, cwes: [], row: makeNotCheckedRow(id, trimStr(e.title) || id, inferLanguage(e, e), trimStr(e.url), trimStr(e.sha), null, null, 'not run', 'Dataset is pinned in manifest but has no recorded result file yet.') });
  }
  if (!latest.size) return notCheckedRecall('Answer-key benchmark results contain no datasets.', methodNote);
  const rank = (id) => { const idx = DATASET_ORDER.indexOf(id); return idx === -1 ? DATASET_ORDER.length : idx; };
  const merged = [...latest.values()].sort((a, b) => (rank(a.row.id) - rank(b.row.id)) || cmp(a.row.id, b.row.id));
  const datasets = merged.map((m) => m.row);
  const classes = buildClassRows(merged.filter((m) => m.row.status === 'scored').map((m) => ({ datasetId: m.row.id, cwes: m.cwes })));
  const totals = { datasetsTotal: datasets.length, datasetsScored: 0, datasetsNotChecked: 0, caught: 0, missed: 0, scoredVulnerable: 0, notCheckedVulnerable: 0, totalVulnerable: 0, scoredRecall: null, overallRecall: null };
  for (const d of datasets) {
    if (d.status === 'scored') {
      totals.datasetsScored += 1; totals.caught += d.caught; totals.missed += d.missed;
      totals.scoredVulnerable += d.scoredVulnerable; totals.notCheckedVulnerable += d.notCheckedVulnerable; totals.totalVulnerable += d.totalVulnerable;
    } else totals.datasetsNotChecked += 1;
  }
  totals.scoredRecall = totals.scoredVulnerable > 0 ? round4(totals.caught / totals.scoredVulnerable) : null;
  totals.overallRecall = totals.totalVulnerable > 0 ? round4(totals.caught / totals.totalVulnerable) : null;
  return { schemaVersion: 1, status: 'PASSED', source: ANSWER_KEY_SOURCE, generatedAt: trimStr(opts.generatedAt) || latestGeneratedAt, methodNote, caveat, totals, datasets, classes };
}

function loadAnswerKeyRecall(answerKeysDir, options = {}) {
  const opts = isObj(options) ? options : {};
  const methodNote = trimStr(opts.methodNote) || ANSWER_KEY_METHOD_NOTE;
  if (!trimStr(answerKeysDir)) return notCheckedRecall('Answer-key directory path is missing.', methodNote);
  let entries;
  try { entries = fs.readdirSync(answerKeysDir); } catch (err) { return notCheckedRecall(`Unable to read answer-key directory: ${err.code || err.message}`, methodNote); }
  const files = entries.filter((n) => RESULTS_FILE_RE.test(n)).sort(cmp);
  if (!files.length) return notCheckedRecall('No results-YYYY-MM-DD.json files found in answer-key directory.', methodNote);
  const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
  const docs = [];
  for (const name of files) {
    try { docs.push(readJson(path.join(answerKeysDir, name))); } catch (err) { return notCheckedRecall(`Failed to parse ${name}: ${err.message}`, methodNote); }
  }
  let datasetsManifest = opts.datasetsManifest || null;
  const manifestPath = path.join(answerKeysDir, 'datasets.json');
  if (!datasetsManifest && fs.existsSync(manifestPath)) {
    try { datasetsManifest = readJson(manifestPath); } catch (err) { return notCheckedRecall(`Failed to parse datasets.json: ${err.message}`, methodNote); }
  }
  return buildAnswerKeyRecallData(docs, { ...opts, datasetsManifest, methodNote });
}

function auditAnswerKeyRecallHonesty(data) {
  if (!isObj(data) || (data.status === undefined && !Array.isArray(data.datasets))) return { status: 'NOT CHECKED', violations: [{ code: 'MISSING_RECALL_DATA', message: 'Answer-key recall data is missing or invalid.' }] };
  if (data.status === 'NOT CHECKED') return { status: 'NOT CHECKED', violations: [{ code: 'UPSTREAM_NOT_CHECKED', message: data.reason || 'Answer-key recall was not checked.' }] };
  const violations = [];
  if (!trimStr(data.methodNote) || data.methodNote.trim().length < 20) violations.push({ code: 'MISSING_METHOD_NOTE', message: 'Answer-key recall data must include an explicit methodNote.' });
  if (!Array.isArray(data.datasets) || !data.datasets.length) violations.push({ code: 'MISSING_DATASETS', message: 'Answer-key recall data must include at least one dataset row.' });
  else for (const d of data.datasets) {
    if (!isObj(d) || !trimStr(d.id)) { violations.push({ code: 'INVALID_DATASET_ROW', message: 'Every dataset row must have a non-empty id.' }); continue; }
    if (d.status === 'scored') {
      if (!isIsoDate(d.date)) violations.push({ code: 'MISSING_DATASET_DATE', datasetId: d.id, message: `Scored dataset "${d.id}" must carry a YYYY-MM-DD date.` });
      if (d.trusted !== true) violations.push({ code: 'UNTRUSTED_SCORED_DATASET', datasetId: d.id, message: `Dataset "${d.id}" cannot report "scored" when trusted !== true.` });
      if (!isInt(d.caught) || !isInt(d.missed) || !isInt(d.scoredVulnerable) || !isInt(d.totalVulnerable)) violations.push({ code: 'INVALID_DATASET_COUNTS', datasetId: d.id, message: `Scored dataset "${d.id}" has invalid integer counts.` });
      else if (d.caught + d.missed !== d.scoredVulnerable || d.totalVulnerable < d.scoredVulnerable) violations.push({ code: 'INCONSISTENT_DATASET_COUNTS', datasetId: d.id, message: `Scored dataset "${d.id}" counts do not reconcile.` });
      if (d.scoredVulnerable > 0 && (!isUnit(d.scoredRecall) || Math.abs(d.scoredRecall - round4(d.caught / d.scoredVulnerable)) > 0.0002)) violations.push({ code: 'INCONSISTENT_RECALL_RATE', datasetId: d.id, message: `Scored dataset "${d.id}" scoredRecall mismatches caught / scoredVulnerable.` });
    } else if (d.status !== 'NOT CHECKED') violations.push({ code: 'INVALID_DATASET_STATUS', datasetId: d.id, message: `Dataset "${d.id}" has unrecognized status "${d.status}".` });
  }
  if (!isObj(data.totals) || !isInt(data.totals.datasetsTotal)) violations.push({ code: 'MISSING_TOTALS', message: 'Answer-key recall data must include a valid totals object.' });
  if (!Array.isArray(data.classes)) violations.push({ code: 'MISSING_CLASSES', message: 'Answer-key recall data must include a classes array.' });
  return { status: violations.length ? 'BLOCKED' : 'PASSED', violations };
}

function resolveAnswerKeyRecall(answerKeyDoc) {
  const validObj = isObj(answerKeyDoc) ? answerKeyDoc : null;
  const audit = auditAnswerKeyRecallHonesty(validObj);
  const verified = Boolean(validObj && validObj.status === 'PASSED' && audit.status === 'PASSED');
  return {
    verified, status: verified ? 'PASSED' : audit.status,
    generatedDate: verified && trimStr(validObj.generatedAt) ? validObj.generatedAt.slice(0, 10) : null,
    source: verified ? trimStr(validObj.source) : null, methodNote: (validObj && trimStr(validObj.methodNote)) || ANSWER_KEY_METHOD_NOTE,
    caveat: verified ? trimStr(validObj.caveat) : null, totals: verified ? validObj.totals : null,
    datasets: verified ? validObj.datasets : [], classes: verified ? validObj.classes : [], data: validObj, audit,
  };
}

const formatAnswerKeyRecallJson = (doc) => `{\n${Object.entries(doc).map(([k, v]) => ((k === 'datasets' || k === 'classes') && Array.isArray(v)
  ? (v.length ? `  ${JSON.stringify(k)}: [\n${v.map((item) => `    ${JSON.stringify(item)}`).join(',\n')}\n  ]` : `  ${JSON.stringify(k)}: []`)
  : `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`)).join(',\n')}\n}\n`;

module.exports = {
  ANSWER_KEY_SOURCE, ANSWER_KEY_METHOD_NOTE, buildAnswerKeyRecallData,
  loadAnswerKeyRecall, auditAnswerKeyRecallHonesty, resolveAnswerKeyRecall, formatAnswerKeyRecallJson,
};
