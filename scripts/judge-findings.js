#!/usr/bin/env node
'use strict';
/**
 * Two-judge AI labelling harness (ADR-034 sections 3, 7, 9). Lab tool: not a
 * production path, nothing in the product imports it.
 *
 *   node scripts/judge-findings.js --report a.sarif[,b.json] --root <checkout>
 *        [--repo-label NAME] [--calibration FILE] [--out-dir DIR] [--cache-dir DIR]
 *        [--model ID] [--model-b ID] [--max-calls N] [--max-usd N] [--date YYYY-MM-DD]
 *   node scripts/judge-findings.js --calibrate --baseline-judgements judgements.json
 *        [--baseline-findings all.jsonl] --repos-dir DIR [--key-results FILE]
 *        [--limit 200] [--calibration-out FILE] [--max-calls N] [--max-usd N]
 *
 * Subscription-agent mode (admin and internal judging, no API key; customers keep BYOK):
 *   1. node scripts/judge-findings.js --export-packets DIR <the same args as above, --report/--root or --calibrate ...>
 *      writes DIR/judge-a.jsonl and DIR/judge-b.jsonl (a {"judge","promptVersion"} header line, then {id, prompt, schema}
 *      per line) and manifest.json; the packets and truth labels go to DIR/.private/state.json, never beside the judge files.
 *      A judge sees a language tag and a code window numbered from 1: no repo path, no real line number.
 *   2. Two judges, Opus and Fable, each a SEPARATE Claude Code agent that reads ONLY its own file, in full. Each writes
 *      DIR/judge-a.out.jsonl or judge-b.out.jsonl: the header line echoed unchanged, then one line per input
 *      {"id","label":"TP|FP|UNSURE","evidence":"<line copied from the code>","reason"}. Never share an agent between the
 *      judges, never let either read the other's file, the manifest or .private/.
 *   3. node scripts/judge-findings.js --import-judgements DIR --model agent:<opus-model> --model-b agent:<fable-model> [same mode flags]
 *      with --calibrate to write reliability-corpus/judge-calibration.json. Same gates as the API path. NOT CHECKED (exit 3):
 *      a malformed line, duplicate, missing answer or unknown id; an answer file whose header is missing or not its own
 *      (swapped files); a state.json found beside the judge files. TP/FP without a quote found in the packet is INVALID.
 * Needs ANTHROPIC_API_KEY (API path only) (BYOK: the caller's key, never a server key). Without
 * it every judgement is NOT CHECKED and the exit code is 3.
 * Exit: 0 every finding judged; 3 NOT CHECKED (no key, cap reached, or a family
 * not calibrated); 1 usage or I/O error.
 */
const fs = require('node:fs');
const path = require('node:path');
const { CHEAP_MODEL, resolveModelChoice } = require('../src/core/engine-models');
const { loadFindings, buildPacket } = require('./lib/judge/packet');
const { Caps, anthropicJudge, judgeAll } = require('./lib/judge/client');
const { combine } = require('./lib/judge/stats');
const C = require('./lib/judge/calibration');
const { buildOutputs } = require('./lib/judge/verdicts');
const {
  adjudicateFindingJudgments,
  rollupRuleStandingFromJudgments,
} = require('../src/core/judging-adjudication');
const { cacheDir: keyCacheDir } = require('./lib/answer-key-fetch');
const agent = require('./lib/judge/agent');

const DEFAULT_CALIBRATION = path.join(__dirname, '..', 'reliability-corpus', 'judge-calibration.json');
const DATASETS = path.join(__dirname, '..', 'reliability-corpus', 'answer-keys', 'datasets.json');

function parseArgs(argv) {
  const o = {
    reports: [], calibrate: false, limit: 200, maxCalls: 400, maxUsd: 5,
    calibration: DEFAULT_CALIBRATION, calibrationOut: DEFAULT_CALIBRATION,
    outDir: path.join('.gatetest', 'judge-out'), cacheDir: null,
    repoLabel: 'unspecified', date: new Date().toISOString().slice(0, 10),
    models: {}, adjudications: null, strictIndependence: false, rollupOut: null,
    holdoutSample: null, holdoutManifest: null,
  };
  const val = (i) => { if (i >= argv.length) throw new Error(`${argv[i - 1]} needs a value`); return argv[i]; };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--report') o.reports.push(...val(++i).split(',').filter(Boolean));
    else if (a === '--root') o.root = path.resolve(val(++i));
    else if (a === '--repo-label') o.repoLabel = val(++i);
    else if (a === '--calibration') o.calibration = path.resolve(val(++i));
    else if (a === '--calibration-out') o.calibrationOut = path.resolve(val(++i));
    else if (a === '--out-dir') o.outDir = path.resolve(val(++i));
    else if (a === '--cache-dir') o.cacheDir = path.resolve(val(++i));
    else if (a === '--model') o.models['ai-a'] = val(++i);
    else if (a === '--model-b') o.models['ai-b'] = val(++i);
    else if (a === '--max-calls') o.maxCalls = Number(val(++i));
    else if (a === '--max-usd') o.maxUsd = Number(val(++i));
    else if (a === '--limit') o.limit = Number(val(++i));
    else if (a === '--date') o.date = val(++i);
    else if (a === '--calibrate') o.calibrate = true;
    else if (a === '--export-packets') o.exportPackets = path.resolve(val(++i));
    else if (a === '--import-judgements') o.importJudgements = path.resolve(val(++i));
    else if (a === '--baseline-judgements') o.baselineJudgements = path.resolve(val(++i));
    else if (a === '--baseline-findings') o.baselineFindings = path.resolve(val(++i));
    else if (a === '--repos-dir') o.reposDir = path.resolve(val(++i));
    else if (a === '--key-results') o.keyResults = path.resolve(val(++i));
    else if (a === '--adjudications') o.adjudications = path.resolve(val(++i));
    else if (a === '--strict-independence') o.strictIndependence = true;
    else if (a === '--rollup-out') o.rollupOut = path.resolve(val(++i));
    else if (a === '--holdout-sample') o.holdoutSample = path.resolve(val(++i));
    else if (a === '--holdout-manifest') o.holdoutManifest = path.resolve(val(++i));
    else throw new Error(`unknown option ${a}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error(`--date must be YYYY-MM-DD, got ${o.date}`);
  if (o.exportPackets && o.importJudgements) throw new Error('--export-packets and --import-judgements are separate steps');
  return o;
}

/** Resolve the two model ids; the cheapest tier is the default for both. */
function resolveModels(chosen) {
  const pick = (raw) => { if (!raw) return CHEAP_MODEL; const r = resolveModelChoice(raw); if (!r.ok) throw new Error(r.error); return r.model; };
  const a = pick(chosen['ai-a']);
  return { 'ai-a': a, 'ai-b': chosen['ai-b'] ? pick(chosen['ai-b']) : a };
}

/** Packets for findings, one per distinct identity; the unbuildable ones are NOT CHECKED with a reason. */
function packetsFor(items) {
  const seen = new Set(); const packets = []; const notChecked = {};
  for (const it of items) {
    if (!it.root) { notChecked['checkout-not-in-manifest'] = (notChecked['checkout-not-in-manifest'] || 0) + 1; continue; }
    const r = buildPacket(it.finding, it.root);
    if (!r.ok) { notChecked[r.reason] = (notChecked[r.reason] || 0) + 1; continue; }
    if (seen.has(r.packet.identity)) continue;
    seen.add(r.packet.identity); packets.push({ packet: r.packet, item: it });
  }
  return { packets, notChecked };
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${JSON.stringify(v, null, 1)}\n`); };

/** Known-answer cases from the baseline and the answer keys, as packets plus their truth. */
function calibrationInputs(o, log) {
  const sources = []; let cases = [];
  if (o.baselineJudgements) {
    if (!o.reposDir) throw new Error('--baseline-judgements needs --repos-dir');
    const b = C.casesFromBaseline({ judgementsFile: o.baselineJudgements, findingsFile: o.baselineFindings, reposDir: o.reposDir });
    cases.push(...b.cases); sources.push({ kind: 'hand-judged-baseline', available: b.cases.length, skipped: b.skipped });
  }
  if (o.keyResults) {
    const k = C.casesFromKeyResults({ resultsFile: o.keyResults, datasetsFile: DATASETS, keyDir: keyCacheDir() });
    cases.push(...k.cases); sources.push({ kind: 'answer-key', side: 'fp-only (the scorer keeps capped false-positive examples only)', available: k.cases.length, skipped: k.skipped });
  }
  if (!cases.length) { log('NOT CHECKED: no known-answer cases could be built (no checkouts found)'); return { sources }; }
  cases = C.sampleCases(cases, o.limit);
  const { packets, notChecked } = packetsFor(cases.map((c) => ({ finding: c.finding, root: c.root, truth: c.truth })));
  const truthById = new Map(packets.map((p) => [p.packet.identity, { truth: p.item.truth, ruleId: p.packet.ruleId }]));
  return { sources, sampled: cases.length, packets: packets.map((p) => p.packet), truthById, notChecked };
}

function writeCalibration(o, { rows, models, truthById, sources, sampled, notChecked, spend }, log) {
  const unjudged = rows.filter((r) => r.a.notChecked || r.b.notChecked).length;
  const cal = C.computeCalibration({ rows: rows.filter((r) => !r.a.notChecked && !r.b.notChecked), models, truthById, sources });
  Object.assign(cal, { calibratedAt: new Date().toISOString(), sampled, unbuildable: notChecked, notCheckedByCap: unjudged, spend });
  writeJson(o.calibrationOut, cal);
  log(`calibration: ${cal.cases} cases, kappa ${cal.kappa}, ai-a ${cal.judges['ai-a'].accuracy}, ai-b ${cal.judges['ai-b'].accuracy}, agreed ${cal.agreed.accuracy} (${cal.agreed.decided}), spend $${cal.spend.usd}`);
  return { exitCode: unjudged ? 3 : 0, summary: cal };
}

const NO_SPEND = { calls: 0, usd: 0, maxUsd: 0 };
const logExport = (log, o, r) => log(`exported ${r.count} packets per judge to ${o.exportPackets} (${Object.entries(r.byFamily).map(([k, n]) => `${k}:${n}`).join(' ')})`);

function logImportRejects(log, rej) {
  if (rej.unknownIds.length) log(`REJECTED: ${rej.unknownIds.length} answer(s) carry an id that was never exported; they were not used`);
  if (rej.unattributedLines) log(`NOT CHECKED: ${rej.unattributedLines} answer line(s) were not valid JSON with an id; the cases they meant to answer read NOT CHECKED`);
  if (rej.missingFiles.length) log(`NOT CHECKED: missing ${rej.missingFiles.join(', ')}`);
}

/** Agent mode, import side: the agents' answers become the rows the API path would have produced. */
function importCalibration(o, log) {
  const models = agent.agentModels(o.models);
  const imp = agent.importJudgements({ dir: o.importJudgements, models });
  if (imp.state.mode !== 'calibrate') throw new Error('this export was made for judging reports, not --calibrate');
  const st = imp.state;
  const truthById = new Map(st.truth.map((t) => [t.id, { truth: t.truth, ruleId: t.ruleId }]));
  logImportRejects(log, imp.rejected);
  const r = writeCalibration(o, { rows: imp.rows, models, truthById, sources: st.sources, sampled: st.sampled, notChecked: st.unbuildable, spend: NO_SPEND }, log);
  return { ...r, exitCode: r.exitCode || (imp.rejected.unknownIds.length || imp.rejected.unattributedLines ? 3 : 0) };
}

async function calibrate(o, judge, log) {
  if (o.importJudgements) return importCalibration(o, log);
  const inp = calibrationInputs(o, log);
  if (!inp.packets) return { exitCode: 3, summary: { notChecked: 'no-cases', sources: inp.sources } };
  if (o.exportPackets) {
    const extra = { truth: [...inp.truthById].map(([id, v]) => ({ id, ...v })), sources: inp.sources, sampled: inp.sampled, unbuildable: inp.notChecked };
    const r = agent.exportPackets({ dir: o.exportPackets, packets: inp.packets, mode: 'calibrate', extra, date: o.date });
    logExport(log, o, r);
    return { exitCode: 0, summary: { exported: r.count, byFamily: r.byFamily } };
  }
  const models = resolveModels(o.models);
  const caps = new Caps({ maxCalls: o.maxCalls, maxUsd: o.maxUsd });
  const rows = await judgeAll({ packets: inp.packets, judge, models, caps, cacheDir: o.cacheDir });
  return writeCalibration(o, { rows, models, truthById: inp.truthById, sources: inp.sources, sampled: inp.sampled, notChecked: inp.notChecked, spend: { calls: caps.calls, usd: Number(caps.usd.toFixed(4)), maxUsd: caps.maxUsd } }, log);
}

/** Agent mode, import side, for judging reports. */
function importedRows(o, log) {
  const models = agent.agentModels(o.models);
  const imp = agent.importJudgements({ dir: o.importJudgements, models });
  if (imp.state.mode !== 'judge') throw new Error('this export was made for --calibrate, not for judging reports');
  logImportRejects(log, imp.rejected);
  const sampleUnparsedFiles = imp.state.holdout && Number.isInteger(imp.state.holdout.unparsedFiles) && imp.state.holdout.unparsedFiles > 0
    ? imp.state.holdout.unparsedFiles
    : 0;
  return { rows: imp.rows, models, notChecked: imp.state.unbuildable || {}, sampleUnparsedFiles, caps: new Caps({ maxCalls: 1, maxUsd: 1 }), rejected: imp.rejected };
}

/** Load multi-repo sampled holdout findings paired with each repo's pinned checkout from manifest.json. */
function loadHoldoutSampleItems(sampleFile, manifestFile) {
  const sampleDoc = readJson(sampleFile);
  const manifestDoc = readJson(manifestFile);
  if (!sampleDoc || !Array.isArray(sampleDoc.sampled)) throw new Error(`${sampleFile}: must have a sampled array`);
  if (!manifestDoc || !Array.isArray(manifestDoc.repos)) throw new Error(`${manifestFile}: must have a repos array`);
  const checkoutByRepo = new Map();
  for (const r of manifestDoc.repos) {
    if (r && typeof r.id === 'string' && typeof r.checkout === 'string' && r.checkout.trim()) {
      checkoutByRepo.set(r.id, r.checkout);
    }
  }
  const items = sampleDoc.sampled.map((item) => ({
    finding: {
      ruleId: item.rule || item.ruleId,
      repo: item.repo || '',
      commit: item.commit || '',
      file: item.file,
      line: Number(item.line) || 1,
      message: item.message || '',
    },
    root: checkoutByRepo.get(item.repo) || null,
  }));
  const sampleUnparsedFiles = Number.isInteger(sampleDoc.unparsedFiles) && sampleDoc.unparsedFiles > 0
    ? sampleDoc.unparsedFiles
    : 0;
  return {
    items,
    meta: {
      week: sampleDoc.week || manifestDoc.week || null,
      seed: sampleDoc.seed || null,
      totalFindings: Number.isInteger(sampleDoc.totalFindings) ? sampleDoc.totalFindings : items.length,
      sampledCount: items.length,
      unparsedFiles: sampleUnparsedFiles,
    },
  };
}

async function liveRows(o, judge, log) {
  let items;
  let holdoutMeta = null;
  if (o.holdoutSample) {
    const loaded = loadHoldoutSampleItems(o.holdoutSample, o.holdoutManifest);
    items = loaded.items;
    holdoutMeta = loaded.meta;
  } else {
    const findings = o.reports.flatMap((f) => loadFindings(path.resolve(f)));
    items = findings.map((finding) => ({ finding, root: o.root }));
  }
  const { packets, notChecked } = packetsFor(items);
  if (o.exportPackets) {
    const extra = { unbuildable: notChecked, ...(holdoutMeta ? { holdout: holdoutMeta } : {}) };
    const r = agent.exportPackets({ dir: o.exportPackets, packets: packets.map((p) => p.packet), mode: 'judge', extra, date: o.date });
    logExport(log, o, r);
    return { done: { exitCode: 0, summary: { exported: r.count, byFamily: r.byFamily, unbuildable: notChecked, sampleUnparsedFiles: holdoutMeta ? holdoutMeta.unparsedFiles : 0 } } };
  }
  const models = resolveModels(o.models);
  const caps = new Caps({ maxCalls: o.maxCalls, maxUsd: o.maxUsd });
  const rows = await judgeAll({ packets: packets.map((p) => p.packet), judge, models, caps, cacheDir: o.cacheDir });
  return { rows, models, notChecked, sampleUnparsedFiles: holdoutMeta ? holdoutMeta.unparsedFiles : 0, caps };
}

/** Load optional third-party adjudications keyed by finding id. */
function loadAdjudications(file) {
  if (!file) return null;
  const raw = readJson(file);
  if (Array.isArray(raw)) {
    const map = {};
    for (const item of raw) {
      if (item && (item.id || item.findingId)) map[item.id || item.findingId] = item;
    }
    return map;
  }
  if (raw && typeof raw === 'object') return raw;
  throw new Error('--adjudications file must be a JSON object or array');
}

/** Adjudicate and roll up a batch of dual-judge records directly through ADR-034 adjudication. */
function evaluateJudgementBatch(records, options = {}) {
  const outcomes = Array.isArray(records) ? records.map((rec) => adjudicateFindingJudgments(rec)) : [];
  const rollup = rollupRuleStandingFromJudgments(records, options);
  return { outcomes, rollup };
}

async function judgeReports(o, judge, log) {
  const hasHoldout = Boolean(o.holdoutSample || o.holdoutManifest);
  if (!o.importJudgements) {
    if (hasHoldout && (!o.holdoutSample || !o.holdoutManifest)) {
      throw new Error('--holdout-sample and --holdout-manifest must be provided together');
    }
    if (!hasHoldout && (!o.reports.length || !o.root)) {
      throw new Error('judging needs --report and --root (or --holdout-sample and --holdout-manifest, or --calibrate)');
    }
  }
  const calibration = fs.existsSync(o.calibration) ? readJson(o.calibration) : null;
  const adjudications = o.adjudications ? loadAdjudications(o.adjudications) : null;
  const src = o.importJudgements ? importedRows(o, log) : await liveRows(o, judge, log);
  if (src.done) return src.done;
  const { rows, models, notChecked, sampleUnparsedFiles = 0, caps } = src;
  const unbuildableCount = Object.values(notChecked).reduce((s, n) => s + n, 0);
  const totalUnparsedFiles = unbuildableCount + sampleUnparsedFiles;
  const out = buildOutputs({
    rows, models, calibration, kappa: combine(rows).kappa,
    repoLabel: o.repoLabel, judgedOn: o.date,
    adjudications, strictIndependence: o.strictIndependence, unparsedFiles: totalUnparsedFiles,
  });
  writeJson(path.join(o.outDir, `${out.doc.id}.json`), out.doc);
  writeJson(path.join(o.outDir, `${out.doc.id}.review.json`), out.review);
  if (o.rollupOut) writeJson(o.rollupOut, out.standingRollup);
  const nc = out.counts.notChecked + unbuildableCount;
  log(`judged ${out.counts.findings}: agreed ${out.counts.agreed}, adjudicated ${out.counts.adjudicated}, emitted ${out.counts.emitted}, disputed ${out.counts.disputed}, invalid ${out.counts.invalid}, blocked ${out.counts.blocked}, not checked ${nc}, unparsed ${totalUnparsedFiles}, kappa ${out.doc.source.kappa}, spend $${caps.usd.toFixed(4)} in ${caps.calls} calls`);
  if (src.rejected && (src.rejected.unknownIds.length || src.rejected.unattributedLines)) {
    return { exitCode: 3, summary: { ...out.counts, notCheckedTotal: nc, unparsedFiles: totalUnparsedFiles, rejected: src.rejected, standingRollup: out.standingRollup } };
  }
  // An imported answer whose quote is not in its packet cannot be told from a guess: it reads NOT CHECKED too.
  const unchecked = nc + sampleUnparsedFiles + (src.rejected ? out.counts.invalid : 0);
  return {
    exitCode: unchecked ? 3 : 0,
    summary: { ...out.counts, notCheckedTotal: nc, unparsedFiles: totalUnparsedFiles, unbuildable: notChecked, gated: out.gated.length, standingRollup: out.standingRollup },
  };
}

/** Entry point; `deps.judge` and `deps.env` are injectable so tests never touch the network. */
async function run(argv, deps = {}) {
  const log = deps.log || ((m) => process.stdout.write(`${m}\n`));
  const env = deps.env || process.env;
  const o = parseArgs(argv);
  let judge = deps.judge;
  if (!judge && !o.exportPackets && !o.importJudgements) {
    const apiKey = (env.ANTHROPIC_API_KEY || '').trim();
    if (!apiKey) {
      log('NOT CHECKED: ANTHROPIC_API_KEY is not set. This harness is BYOK only and never uses a server key; no judgement was made and nothing was sent.');
      return { exitCode: 3, summary: { notChecked: 'no-api-key' } };
    }
    judge = anthropicJudge({ apiKey });
  }
  try {
    return await (o.calibrate ? calibrate(o, judge, log) : judgeReports(o, judge, log));
  } catch (err) {
    if (!err.notChecked) throw err;
    log(`NOT CHECKED: ${err.message}`);
    return { exitCode: 3, summary: { notChecked: err.message } };
  }
}

if (require.main === module) {
  run(process.argv.slice(2)).then((r) => process.exit(r.exitCode), (err) => { process.stderr.write(`judge-findings: ${err.message}\n`); process.exit(1); });
}

module.exports = { run, parseArgs, resolveModels, loadAdjudications, loadHoldoutSampleItems, evaluateJudgementBatch };
