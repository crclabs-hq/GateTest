#!/usr/bin/env node
'use strict';
/**
 * Weekly corpus growth, pinned-SHA integrity, archived-malware inertness,
 * and planted-malware recall-floor operator check (ADR-015 §4, GT-S.15).
 *
 * Pure static metadata verification via src/core/corpus-growth-verifier.js;
 * never executes archived payloads and never fakes PASSED over missing data.
 *
 * Exit codes (three-state honesty):
 *   0  PASSED
 *   1  BLOCKED (growth below floor, unpinned SHA, unsafe inert archive, or low malware recall)
 *   2  NOT CHECKED (missing/unreadable manifest, bad args, or strict malware floor not checked)
 *
 * Usage:
 *   node scripts/ops/corpus-growth-check.js
 *   node scripts/ops/corpus-growth-check.js --manifest <path> --now <iso> [--json]
 *   node scripts/ops/corpus-growth-check.js --manifest <path> --malware-cases <path> --malware-detections <path>
 */

const fs = require('fs');
const path = require('path');
const {
  DEFAULTS,
  verifyWeeklyCorpusGrowth,
  verifyArchivedMalwareInertness,
  evaluatePlantedMalwareFloor,
} = require('../../src/core/corpus-growth-verifier');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_MANIFEST = path.join(ROOT, 'reliability-corpus', 'real-world.json');

function parseNum(flag, raw, { integer = false } = {}) {
  const n = Number(raw);
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) {
    throw new Error(`${flag} must be a valid ${integer ? 'integer' : 'number'}, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function parseArgs(argv) {
  const opts = {
    manifest: DEFAULT_MANIFEST,
    malwareCases: null,
    malwareDetections: null,
    now: undefined,
    minAddedPerWeek: DEFAULTS.minAddedPerWeek,
    windowDays: DEFAULTS.windowDays,
    minAiGenerated: DEFAULTS.minAiGenerated,
    minRecall: DEFAULTS.minRecall,
    minCases: DEFAULTS.minCases,
    strictMalware: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--strict-malware') opts.strictMalware = true;
    else if (a === '--manifest' && argv[i + 1]) opts.manifest = argv[++i];
    else if (a.startsWith('--manifest=')) opts.manifest = a.slice(11);
    else if (a === '--malware-cases' && argv[i + 1]) opts.malwareCases = argv[++i];
    else if (a.startsWith('--malware-cases=')) opts.malwareCases = a.slice(16);
    else if (a === '--malware-detections' && argv[i + 1]) opts.malwareDetections = argv[++i];
    else if (a.startsWith('--malware-detections=')) opts.malwareDetections = a.slice(21);
    else if (a === '--now' && argv[i + 1]) opts.now = argv[++i];
    else if (a.startsWith('--now=')) opts.now = a.slice(6);
    else if (a === '--min-added-per-week' && argv[i + 1]) opts.minAddedPerWeek = parseNum(a, argv[++i], { integer: true });
    else if (a.startsWith('--min-added-per-week=')) opts.minAddedPerWeek = parseNum('--min-added-per-week', a.slice(21), { integer: true });
    else if (a === '--window-days' && argv[i + 1]) opts.windowDays = parseNum(a, argv[++i]);
    else if (a.startsWith('--window-days=')) opts.windowDays = parseNum('--window-days', a.slice(14));
    else if (a === '--min-ai-generated' && argv[i + 1]) opts.minAiGenerated = parseNum(a, argv[++i], { integer: true });
    else if (a.startsWith('--min-ai-generated=')) opts.minAiGenerated = parseNum('--min-ai-generated', a.slice(19), { integer: true });
    else if (a === '--min-recall' && argv[i + 1]) opts.minRecall = parseNum(a, argv[++i]);
    else if (a.startsWith('--min-recall=')) opts.minRecall = parseNum('--min-recall', a.slice(13));
    else if (a === '--min-cases' && argv[i + 1]) opts.minCases = parseNum(a, argv[++i], { integer: true });
    else if (a.startsWith('--min-cases=')) opts.minCases = parseNum('--min-cases', a.slice(12), { integer: true });
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function readJsonList(filePath, keys, label) {
  let raw;
  try {
    raw = fs.readFileSync(path.resolve(filePath), 'utf8');
  } catch (err) {
    return { ok: false, error: `${label} unreadable (${err.code || err.message})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `${label} invalid JSON (${err.message})` };
  }
  if (Array.isArray(parsed)) return { ok: true, items: parsed };
  for (const k of keys) if (parsed && Array.isArray(parsed[k])) return { ok: true, items: parsed[k] };
  return { ok: false, error: `${label} must be a JSON array or contain one of [${keys.join(', ')}]` };
}

function runCorpusGrowthCheck(opts = {}) {
  const manifestPath = opts.manifest || DEFAULT_MANIFEST;
  const manifestRes = Array.isArray(opts.entries)
    ? { ok: true, items: opts.entries }
    : readJsonList(manifestPath, ['repos', 'entries'], 'corpus manifest');

  if (!manifestRes.ok) {
    return {
      status: 'NOT CHECKED',
      exitCode: 2,
      manifestPath,
      reason: manifestRes.error,
      growth: verifyWeeklyCorpusGrowth(null, { now: opts.now }),
      inertness: { ok: false, violations: [manifestRes.error], count: 0 },
      plantedMalware: evaluatePlantedMalwareFloor(null, null),
    };
  }

  const entries = manifestRes.items;
  const growth = verifyWeeklyCorpusGrowth(entries, {
    minAddedPerWeek: opts.minAddedPerWeek,
    windowDays: opts.windowDays,
    minAiGenerated: opts.minAiGenerated,
    now: opts.now,
  });
  const inertness = verifyArchivedMalwareInertness(entries);

  const malwareRequested = Boolean(opts.malwareCases || opts.malwareDetections || opts.cases || opts.detections);
  let casesList = Array.isArray(opts.cases) ? opts.cases : null;
  let detectionsList = Array.isArray(opts.detections) ? opts.detections : null;
  const ioErrors = [];

  if (!casesList && opts.malwareCases) {
    const r = readJsonList(opts.malwareCases, ['cases', 'vulns', 'plantedCases'], 'malware cases');
    if (r.ok) casesList = r.items;
    else ioErrors.push(r.error);
  }
  if (!detectionsList && opts.malwareDetections) {
    const r = readJsonList(opts.malwareDetections, ['detections', 'findings'], 'malware detections');
    if (r.ok) detectionsList = r.items;
    else ioErrors.push(r.error);
  }

  const plantedMalware = ioErrors.length > 0
    ? {
      status: 'NOT CHECKED', recall: null, minRecall: opts.minRecall ?? DEFAULTS.minRecall,
      minCases: opts.minCases ?? DEFAULTS.minCases, totalCases: 0, detectedCount: 0, missedCases: [], violations: ioErrors,
    }
    : evaluatePlantedMalwareFloor(detectionsList, casesList, {
      minRecall: opts.minRecall,
      minCases: opts.minCases,
    });

  let status = 'PASSED';
  let exitCode = 0;
  if (growth.status === 'BLOCKED' || !inertness.ok || plantedMalware.status === 'BLOCKED') {
    status = 'BLOCKED';
    exitCode = 1;
  } else if (
    growth.status === 'NOT CHECKED'
    || ((Boolean(opts.strictMalware) || malwareRequested) && plantedMalware.status === 'NOT CHECKED')
  ) {
    status = 'NOT CHECKED';
    exitCode = 2;
  }

  return {
    status,
    exitCode,
    manifestPath,
    entryCount: entries.length,
    growth,
    inertness,
    plantedMalware,
  };
}

function formatReport(res) {
  const lines = [
    `CORPUS GROWTH CHECK: ${res.status}`,
    `  Weekly growth: ${res.growth.status} (${res.growth.recentAddedCount}/${res.growth.requiredPerWeek} recent pinned, ${res.growth.aiGeneratedCount} ai-generated, ${res.growth.unpinnedEntries.length} unpinned)`,
    `  Archived malware inertness: ${res.inertness.ok ? 'PASSED' : 'BLOCKED'} (${res.inertness.count} archived entry/entries)`,
    `  Planted malware floor: ${res.plantedMalware.status}${res.plantedMalware.totalCases > 0 ? ` (${res.plantedMalware.detectedCount}/${res.plantedMalware.totalCases}, recall ${res.plantedMalware.recall === null ? 'n/a' : `${(res.plantedMalware.recall * 100).toFixed(1)}%`})` : ''}`,
  ];
  if (res.reason) lines.push(`  Reason: ${res.reason}`);
  for (const v of res.growth.violations || []) lines.push(`  - [growth] ${v}`);
  for (const v of res.inertness.violations || []) lines.push(`  - [inertness] ${v}`);
  for (const v of res.plantedMalware.violations || []) lines.push(`  - [planted-malware] ${v}`);
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const res = runCorpusGrowthCheck(opts);
  process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${formatReport(res)}\n`);
  return res.exitCode;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`corpus-growth-check: ${err.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { parseArgs, runCorpusGrowthCheck, formatReport };
