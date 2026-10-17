#!/usr/bin/env node
/**
 * generate-fp-ledger-stats.js — writes the false-positive SLA numbers derived
 * from docs/precision/retractions.json (Doctrine #7, Generated over typed; the
 * Fifty, move 20). The arithmetic lives in src/core/fp-ledger.js; this script
 * only reads and writes.
 *
 * Two outputs:
 *   - the ledger's own derived fields (`reportedCount`, `medianHoursToFix`, …)
 *     — rewritten by a person after editing `entries`;
 *   - website/app/data/fp-ledger-stats.json — the counts only, which /trust
 *     imports (the website cannot import from outside `website/`, the same
 *     reason precision.json and site-stats.json are mirrored there).
 *
 * `--website-only` is the website `prebuild` mode (2026-10-15: /trust said the
 * counter was "regenerated at build time" while the prebuild never ran this).
 * It writes ONLY the website copy, computed from `entries` directly, so a
 * build can never publish a stale count even when the ledger's own derived
 * fields were not refreshed — and never writes under docs/, which the box's
 * deploy guard (SELF_DIRTIED in scripts/deploy/deploy-on-box.sh) does not
 * expect a build to touch. Both outputs are a pure function of `entries`
 * (no wall clock), so on a consistent checkout the build rewrites identical
 * bytes and dirties nothing.
 *
 * Usage:
 *   node scripts/generate-fp-ledger-stats.js                 # ledger + website copy
 *   node scripts/generate-fp-ledger-stats.js --website-only  # website copy only (prebuild)
 *   node scripts/generate-fp-ledger-stats.js --dry-run       # print, write nothing
 *
 *   --ledger=<path> / --out=<path> redirect the two files (tests only; flags,
 *   not env vars, so no deploy env ever has to know about them).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { computeStats, hoursBetween, median, STAT_KEYS } = require('../src/core/fp-ledger');

const LEDGER_PATH = path.join(__dirname, '..', 'docs', 'precision', 'retractions.json');
const WEBSITE_COPY_PATH = path.join(__dirname, '..', 'website', 'app', 'data', 'fp-ledger-stats.json');

/** The value of `--name=<value>`, or the fallback when the flag is absent or empty. */
function flagValue(argv, name, fallback) {
  const prefix = `--${name}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit && hit.length > prefix.length ? hit.slice(prefix.length) : fallback;
}

const toJson = (value) => JSON.stringify(value, null, 2) + '\n';

/**
 * Derived fields an older generator wrote and this one no longer owns: the
 * wall-clock `generatedAt`, and the per-ENTRY `timedCount` (2026-10-16 the
 * median became per report — timedReportCount / timedRuleCount).
 */
const RETIRED_KEYS = Object.freeze(['generatedAt', 'timedCount']);

/** The ledger with its derived fields replaced (key order kept; retired keys dropped). */
function withStats(ledger, stats) {
  const next = { ...ledger, ...stats };
  for (const k of RETIRED_KEYS) if (!Object.prototype.hasOwnProperty.call(stats, k)) delete next[k];
  return next;
}

function websiteCopy(stats) {
  return Object.fromEntries(STAT_KEYS.map((k) => [k, stats[k]]));
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const websiteOnly = argv.includes('--website-only');
  const ledgerPath = flagValue(argv, 'ledger', LEDGER_PATH);
  const outPath = flagValue(argv, 'out', WEBSITE_COPY_PATH);
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const stats = computeStats(ledger);
  const ledgerText = toJson(withStats(ledger, stats));
  const copyText = toJson(websiteCopy(stats));
  if (dryRun) {
    if (!websiteOnly) process.stdout.write(ledgerText);
    process.stdout.write(copyText);
    return;
  }
  if (!websiteOnly) fs.writeFileSync(ledgerPath, ledgerText);
  fs.writeFileSync(outPath, copyText);
  console.log(
    `[fp-ledger] ${stats.retractedCount}/${stats.reportedCount} retracted · `
    + `median ${stats.medianHoursToFix ?? 'n/a'}h to a fix over ${stats.timedReportCount} timed report(s) `
    + `(${stats.timedRuleCount} rules, ${stats.lowerBoundReportCount} timed from a lower bound) · `
    + `${stats.untimedCount} dated from the fix, not timed · ${stats.openCount} open`
  );
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { computeStats, hoursBetween, median, withStats, websiteCopy, RETIRED_KEYS, LEDGER_PATH, WEBSITE_COPY_PATH };
