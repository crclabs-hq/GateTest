#!/usr/bin/env node
'use strict';

/**
 * ADR-025 Signed Finding-Label Batch Ingestion & Field-Precision Aggregator CLI (GT-F.223).
 * Verifies signed per-merged-PR label batches, cross-checks minted finding IDs per repo,
 * enforces per-repo K-cap and protected-family human-queue-only guards, and emits
 * deterministic field precision + false-positive control-pair fix queue JSON.
 *
 * Exit codes: 0 = ok, 1 = rejected (tampered / cross-repo / invalid), 2 = NOT CHECKED / bad args.
 */

const fs = require('node:fs');
const path = require('node:path');
const { ingestSignedLabelBatches } = require('../src/core/finding-labels-standing');
const { mintFindingIds, scanKeyOf } = require('../src/core/finding-label-id');

const USAGE = [
  'GateTest ADR-025 Finding-Label Batch Ingestor (offline, deterministic)',
  '',
  'Usage:',
  '  gatetest-label-ingest --batch <file.json> [--batch <file2.json> ...] [options]',
  '  gatetest-label-ingest --batches-dir <dir> [options]',
  '',
  'Options:',
  '  --batch <file>          Signed label batch JSON file (repeatable; object or array)',
  '  --batches-dir <dir>     Directory of signed label batch *.json files',
  '  --minted <file>         Minted finding registry JSON (findingId map or scan list)',
  '  --secret <hmac-secret>  HMAC secret (or env GATETEST_LABEL_BATCH_SECRET)',
  '  --max-per-repo <k>      Per-repo per-rule label cap (default: 5, ADR-025 K=5)',
  '  --min-sample <n>        Minimum judged labels before standing action (default: 10)',
  '  --min-orgs <n>          Minimum distinct orgs before demotion (default: 5)',
  '  --min-fp <n>            Minimum FP count for control-pair fix queue (default: 2)',
  '  --out-precision <file>  Write deterministic field precision JSON',
  '  --out-queue <file>      Write deterministic FP control-pair fix queue JSON',
  '  --json                  Print full JSON report to stdout',
  '  --help, -h              Show this help',
  '',
  'Exit codes: 0 ok, 1 rejected, 2 NOT CHECKED / invalid arguments.',
  '',
].join('\n');

function takeInt(raw, flag) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
  return n;
}

function parseArgs(argv) {
  const opts = {
    batches: [],
    batchesDir: null,
    minted: null,
    secret: null,
    maxPerRepo: 5,
    minSample: 10,
    minOrgs: 5,
    minFp: 2,
    outPrecision: null,
    outQueue: null,
    json: false,
    help: false,
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    const eq = a.indexOf('=');
    const flag = eq !== -1 ? a.slice(0, eq) : a;
    const nextVal = () => {
      const v = eq !== -1 ? a.slice(eq + 1) : args[++i];
      if (!v || (eq === -1 && v.startsWith('--'))) throw new Error(`${flag} requires a value`);
      return v;
    };
    if (flag === '--batch') opts.batches.push(nextVal());
    else if (flag === '--batches-dir') opts.batchesDir = nextVal();
    else if (flag === '--minted') opts.minted = nextVal();
    else if (flag === '--secret') opts.secret = nextVal();
    else if (flag === '--max-per-repo') opts.maxPerRepo = takeInt(nextVal(), flag);
    else if (flag === '--min-sample') opts.minSample = takeInt(nextVal(), flag);
    else if (flag === '--min-orgs') opts.minOrgs = takeInt(nextVal(), flag);
    else if (flag === '--min-fp') opts.minFp = takeInt(nextVal(), flag);
    else if (flag === '--out-precision') opts.outPrecision = nextVal();
    else if (flag === '--out-queue') opts.outQueue = nextVal();
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function readJsonFile(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(path.resolve(filePath), 'utf8');
  } catch (err) {
    throw new Error(`Unable to read ${label} "${filePath}": ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} "${filePath}": ${err.message}`);
  }
}

function loadMintedRegistry(filePath) {
  const data = readJsonFile(filePath, 'minted registry');
  if (Array.isArray(data)) {
    const map = new Map();
    for (const scan of data) {
      if (!scan || typeof scan !== 'object' || !Array.isArray(scan.findings)) continue;
      const key = scan.scanKey || scanKeyOf({ eventId: scan.eventId, repository: scan.repository || scan.repo, sha: scan.sha });
      const ids = mintFindingIds(key, scan.findings);
      const repo = scan.repository || scan.repo || '';
      ids.forEach((id, idx) => {
        const f = scan.findings[idx];
        map.set(id, { repo, rule: f.rule || f.ruleId || null, file: f.file || null, line: f.line ?? null });
      });
    }
    return map;
  }
  if (data && typeof data === 'object') return data;
  throw new Error('Minted registry must be a JSON object map or scan array');
}

function loadRawBatches(opts) {
  const files = [...opts.batches];
  if (opts.batchesDir) {
    const dir = path.resolve(opts.batchesDir);
    let entries;
    try { entries = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); }
    catch (err) { throw new Error(`Unable to read --batches-dir "${opts.batchesDir}": ${err.message}`); }
    for (const f of entries) files.push(path.join(dir, f));
  }
  const out = [];
  for (const file of files) {
    const parsed = readJsonFile(file, 'batch');
    if (Array.isArray(parsed)) out.push(...parsed);
    else out.push(parsed);
  }
  return out;
}

function writeJsonDeterministic(filePath, value) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function runLabelIngestCli(argv, env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (opts.batches.length === 0 && !opts.batchesDir) {
    process.stderr.write(`Error: --batch <file> or --batches-dir <dir> is required\n\n${USAGE}`);
    return 2;
  }
  const secret = opts.secret || (env && env.GATETEST_LABEL_BATCH_SECRET) || '';
  if (!secret) {
    process.stderr.write('Error: HMAC secret is required via --secret or GATETEST_LABEL_BATCH_SECRET (NOT CHECKED)\n');
    return 2;
  }
  let rawBatches;
  let mintedFindings;
  try {
    rawBatches = loadRawBatches(opts);
    if (opts.minted) mintedFindings = loadMintedRegistry(opts.minted);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 2;
  }
  const result = ingestSignedLabelBatches(rawBatches, {
    secret,
    mintedFindings,
    maxPerRepoPerRule: opts.maxPerRepo,
    protectedHumanQueueOnly: true,
    minSample: opts.minSample,
    minDistinctOrgs: opts.minOrgs,
    minFpCount: opts.minFp,
  });
  if (result.status === 'ok') {
    if (opts.outPrecision && result.precision) writeJsonDeterministic(opts.outPrecision, result.precision);
    if (opts.outQueue && result.fixQueue) writeJsonDeterministic(opts.outQueue, result.fixQueue);
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[gatetest-label-ingest] status=${result.status} accepted=${result.accepted} duplicate=${result.duplicate} rejected=${result.rejected} rules=${result.precision ? result.precision.rules.length : 0} queued=${result.fixQueue ? result.fixQueue.totalQueued : 0}\n`,
    );
  }
  if (result.status === 'ok') return 0;
  return result.status === 'rejected' ? 1 : 2;
}

if (require.main === module) {
  process.exitCode = runLabelIngestCli(process.argv.slice(2));
}

module.exports = { runLabelIngestCli, parseArgs, loadMintedRegistry };
