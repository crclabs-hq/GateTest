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
 * Needs ANTHROPIC_API_KEY (BYOK: the caller's key, never a server key). Without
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
const { cacheDir: keyCacheDir } = require('./lib/answer-key-fetch');

const DEFAULT_CALIBRATION = path.join(__dirname, '..', 'reliability-corpus', 'judge-calibration.json');
const DATASETS = path.join(__dirname, '..', 'reliability-corpus', 'answer-keys', 'datasets.json');

function parseArgs(argv) {
  const o = { reports: [], calibrate: false, limit: 200, maxCalls: 400, maxUsd: 5, calibration: DEFAULT_CALIBRATION, calibrationOut: DEFAULT_CALIBRATION, outDir: path.join('.gatetest', 'judge-out'), cacheDir: null, repoLabel: 'unspecified', date: new Date().toISOString().slice(0, 10), models: {} };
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
    else if (a === '--baseline-judgements') o.baselineJudgements = path.resolve(val(++i));
    else if (a === '--baseline-findings') o.baselineFindings = path.resolve(val(++i));
    else if (a === '--repos-dir') o.reposDir = path.resolve(val(++i));
    else if (a === '--key-results') o.keyResults = path.resolve(val(++i));
    else throw new Error(`unknown option ${a}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error(`--date must be YYYY-MM-DD, got ${o.date}`);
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
    const r = buildPacket(it.finding, it.root);
    if (!r.ok) { notChecked[r.reason] = (notChecked[r.reason] || 0) + 1; continue; }
    if (seen.has(r.packet.identity)) continue;
    seen.add(r.packet.identity); packets.push({ packet: r.packet, item: it });
  }
  return { packets, notChecked };
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${JSON.stringify(v, null, 1)}\n`); };

async function calibrate(o, judge, log) {
  const models = resolveModels(o.models);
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
  if (!cases.length) { log('NOT CHECKED: no known-answer cases could be built (no checkouts found)'); return { exitCode: 3, summary: { notChecked: 'no-cases', sources } }; }
  cases = C.sampleCases(cases, o.limit);
  const { packets, notChecked } = packetsFor(cases.map((c) => ({ finding: c.finding, root: c.root, truth: c.truth })));
  const truthById = new Map(packets.map((p) => [p.packet.identity, { truth: p.item.truth, ruleId: p.packet.ruleId }]));
  const caps = new Caps({ maxCalls: o.maxCalls, maxUsd: o.maxUsd });
  const rows = await judgeAll({ packets: packets.map((p) => p.packet), judge, models, caps, cacheDir: o.cacheDir });
  const unjudged = rows.filter((r) => r.a.notChecked || r.b.notChecked).length;
  const cal = C.computeCalibration({ rows: rows.filter((r) => !r.a.notChecked && !r.b.notChecked), models, truthById, sources });
  Object.assign(cal, { calibratedAt: new Date().toISOString(), sampled: cases.length, unbuildable: notChecked, notCheckedByCap: unjudged, spend: { calls: caps.calls, usd: Number(caps.usd.toFixed(4)), maxUsd: caps.maxUsd } });
  writeJson(o.calibrationOut, cal);
  log(`calibration: ${cal.cases} cases, kappa ${cal.kappa}, ai-a ${cal.judges['ai-a'].accuracy}, ai-b ${cal.judges['ai-b'].accuracy}, agreed ${cal.agreed.accuracy} (${cal.agreed.decided}), spend $${cal.spend.usd}`);
  return { exitCode: unjudged ? 3 : 0, summary: cal };
}

async function judgeReports(o, judge, log) {
  if (!o.reports.length || !o.root) throw new Error('judging needs --report and --root (or use --calibrate)');
  const models = resolveModels(o.models);
  const calibration = fs.existsSync(o.calibration) ? readJson(o.calibration) : null;
  const findings = o.reports.flatMap((f) => loadFindings(path.resolve(f)));
  const { packets, notChecked } = packetsFor(findings.map((finding) => ({ finding, root: o.root })));
  const caps = new Caps({ maxCalls: o.maxCalls, maxUsd: o.maxUsd });
  const rows = await judgeAll({ packets: packets.map((p) => p.packet), judge, models, caps, cacheDir: o.cacheDir });
  const out = buildOutputs({ rows, models, calibration, kappa: combine(rows).kappa, repoLabel: o.repoLabel, judgedOn: o.date });
  writeJson(path.join(o.outDir, `${out.doc.id}.json`), out.doc);
  writeJson(path.join(o.outDir, `${out.doc.id}.review.json`), out.review);
  const nc = out.counts.notChecked + Object.values(notChecked).reduce((s, n) => s + n, 0);
  log(`judged ${out.counts.findings}: agreed ${out.counts.agreed}, emitted ${out.counts.emitted}, disputed ${out.counts.disputed}, invalid ${out.counts.invalid}, not checked ${nc}, kappa ${out.doc.source.kappa}, spend $${caps.usd.toFixed(4)} in ${caps.calls} calls`);
  return { exitCode: nc ? 3 : 0, summary: { ...out.counts, notCheckedTotal: nc, unbuildable: notChecked, gated: out.gated.length } };
}

/** Entry point; `deps.judge` and `deps.env` are injectable so tests never touch the network. */
async function run(argv, deps = {}) {
  const log = deps.log || ((m) => process.stdout.write(`${m}\n`));
  const env = deps.env || process.env;
  const o = parseArgs(argv);
  let judge = deps.judge;
  if (!judge) {
    const apiKey = (env.ANTHROPIC_API_KEY || '').trim();
    if (!apiKey) {
      log('NOT CHECKED: ANTHROPIC_API_KEY is not set. This harness is BYOK only and never uses a server key; no judgement was made and nothing was sent.');
      return { exitCode: 3, summary: { notChecked: 'no-api-key' } };
    }
    judge = anthropicJudge({ apiKey });
  }
  return o.calibrate ? calibrate(o, judge, log) : judgeReports(o, judge, log);
}

if (require.main === module) {
  run(process.argv.slice(2)).then((r) => process.exit(r.exitCode), (err) => { process.stderr.write(`judge-findings: ${err.message}\n`); process.exit(1); });
}

module.exports = { run, parseArgs, resolveModels };
