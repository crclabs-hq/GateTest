#!/usr/bin/env node
'use strict';

/**
 * Single-command rule-standing regenerator & mirror sync.
 *
 * Parallel precision waves (Waves 3-23+) each add an independent verdict file
 * under reliability-corpus/verdicts/*.json. During rebase or merge-train
 * integration, running `node scripts/sync-rule-standing.js` deterministically
 * regenerates website/app/data/rule-standing.json and mirrors it byte-for-byte
 * to lib/rule-standing.json — eliminating manual JSON merge conflict edits.
 *
 * Pass `--check` to verify both files match the generator output (exit 1 on drift).
 * Pass `--ratchet` / `--ratchet-base <file>` to enforce ADR-015 standing ratchet checks,
 * and `--pr-summary` to emit the markdown transition summary.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  diffStandingLedgers,
  evaluateStandingRatchet,
  buildStandingChangePrSummary,
} = require('../src/core/standing-ratchet-guard');

const ROOT = path.resolve(__dirname, '..');
const GENERATOR = path.join(ROOT, 'scripts', 'generate-rule-standing.js');
const WEB_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_PATH = path.join(ROOT, 'lib', 'rule-standing.json');

function parseLedgerJson(raw) {
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; } // error-ok — malformed ledger surfaces as NOT CHECKED in ratchet guard
}

function resolveBaseLedger(ratchetBase, fallbackRaw) {
  if (ratchetBase && typeof ratchetBase === 'object') return ratchetBase;
  if (typeof ratchetBase === 'string') {
    const raw = fs.existsSync(ratchetBase) ? fs.readFileSync(ratchetBase, 'utf8') : null;
    return parseLedgerJson(raw);
  }
  return parseLedgerJson(fallbackRaw);
}

function evaluateSyncRatchet(baseLedger, targetLedger, ratchetOptions) {
  const diff = diffStandingLedgers(baseLedger, targetLedger);
  const ratchet = evaluateStandingRatchet(baseLedger, targetLedger, ratchetOptions);
  const prSummary = buildStandingChangePrSummary(ratchet);
  return { diff, ratchet, prSummary };
}

function syncRuleStanding({ root = ROOT, check = false, ratchet = false, ratchetBase = null, ratchetOptions = {} } = {}) {
  const generator = path.join(root, 'scripts', 'generate-rule-standing.js');
  const webPath = path.join(root, 'website', 'app', 'data', 'rule-standing.json');
  const libPath = path.join(root, 'lib', 'rule-standing.json');

  if (check) {
    const beforeWeb = fs.existsSync(webPath) ? fs.readFileSync(webPath, 'utf8') : null;
    const beforeLib = fs.existsSync(libPath) ? fs.readFileSync(libPath, 'utf8') : null;
    if (beforeWeb === null || beforeLib === null) {
      return { ok: false, reason: 'missing rule-standing.json in website/app/data or lib' };
    }
    if (beforeWeb !== beforeLib) {
      return { ok: false, reason: 'lib/rule-standing.json differs from website/app/data/rule-standing.json' };
    }
    try {
      execFileSync(process.execPath, [generator, '--check'], { cwd: root, stdio: 'pipe' });
    } catch (err) {
      return { ok: false, reason: (err.stderr || err.message || 'generator --check failed').toString().trim() };
    }
    const webLedger = parseLedgerJson(beforeWeb);
    const baseLedger = resolveBaseLedger(ratchetBase, beforeWeb);
    const evaluated = evaluateSyncRatchet(baseLedger, webLedger, ratchetOptions);
    if (evaluated.ratchet.status !== 'PASSED') {
      return { ok: false, reason: `ratchet ${evaluated.ratchet.summary}`, ...evaluated };
    }
    return { ok: true, synced: true, ...evaluated };
  }

  const beforeRaw = fs.existsSync(webPath) ? fs.readFileSync(webPath, 'utf8') : null;
  if (ratchet || ratchetBase) {
    const dryRaw = execFileSync(process.execPath, [generator, '--dry-run'], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const baseLedger = resolveBaseLedger(ratchetBase, beforeRaw);
    const evaluated = evaluateSyncRatchet(baseLedger, parseLedgerJson(dryRaw), ratchetOptions);
    if (evaluated.ratchet.status !== 'PASSED') {
      return { ok: false, synced: false, reason: `ratchet ${evaluated.ratchet.summary}`, ...evaluated };
    }
  }

  execFileSync(process.execPath, [generator], { cwd: root, stdio: 'inherit' });
  const fresh = fs.readFileSync(webPath, 'utf8');
  fs.writeFileSync(libPath, fresh);
  const parsed = JSON.parse(fresh);
  const proven = (parsed.rules || []).filter((r) => r.standing === 'proven').length;
  const evaluated = evaluateSyncRatchet(resolveBaseLedger(ratchetBase, beforeRaw || fresh), parsed, ratchetOptions);
  return { ok: true, synced: true, proven, total: (parsed.rules || []).length, ...evaluated };
}

function parseSyncArgs(argv) {
  const opts = { check: false, ratchet: false, ratchetBase: null, prSummary: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--ratchet') opts.ratchet = true;
    else if (a === '--pr-summary') opts.prSummary = true;
    else if (a === '--ratchet-base') { opts.ratchet = true; opts.ratchetBase = path.resolve(argv[++i]); }
  }
  return opts;
}

if (require.main === module) {
  const opts = parseSyncArgs(process.argv.slice(2));
  const res = syncRuleStanding(opts);
  if (opts.prSummary && res.prSummary) process.stdout.write(res.prSummary);
  if (!res.ok) {
    console.error(`[sync-rule-standing] DRIFT: ${res.reason}`);
    process.exit(1);
  }
  console.log(opts.check
    ? '[sync-rule-standing] OK: website/app/data/rule-standing.json and lib/rule-standing.json match generator output'
    : `[sync-rule-standing] SYNCED: ${res.proven} proven of ${res.total} rules -> website/app/data/rule-standing.json & lib/rule-standing.json`);
}

module.exports = { syncRuleStanding, evaluateSyncRatchet, WEB_PATH, LIB_PATH, GENERATOR };
