#!/usr/bin/env node
/**
 * precision-proof-ledger-sync.js (GT-S.30) — keeps `artifacts/precision-proof.json`
 * `ledgerCounts` equal to the rule-standing ledger it summarises.
 *
 * One source: `website/app/data/rule-standing.json`, written only by
 * `scripts/generate-rule-standing.js`. The proof artifact copied its counts at
 * measurement time and was never refreshed when the ledger was regenerated, so it
 * read proven 0 of 141 while the ledger read proven 103 of 239. Nothing here
 * measures a rule: counts are tallied from each rule's own `standing`.
 *
 * Usage:
 *   node scripts/precision-proof-ledger-sync.js          # rewrite ledgerCounts in the artifact
 *   node scripts/precision-proof-ledger-sync.js --check  # exit 1 on drift, 3 when a source is unreadable
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const PROOF_PATH = path.join(ROOT, 'artifacts', 'precision-proof.json');

/** Tally standings from the rules themselves; the ledger's own `counts` must agree. */
function tallyLedger(ledger) {
  const counts = { proven: 0, warning: 0, unproven: 0, total: 0 };
  for (const rule of ledger.rules || []) {
    if (!Object.prototype.hasOwnProperty.call(counts, rule.standing) || rule.standing === 'total') {
      throw new Error(`rule ${rule.ruleId} has unknown standing ${JSON.stringify(rule.standing)}`);
    }
    counts[rule.standing] += 1;
    counts.total += 1;
  }
  return counts;
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

/** @returns {{status:'ok'|'drift'|'not_checked', reason?:string, expected?:object, actual?:object}} */
function checkProofLedger(options = {}) {
  const ledgerPath = options.ledgerPath || LEDGER_PATH;
  const proofPath = options.proofPath || PROOF_PATH;
  let ledger; let proof;
  try { ledger = readJson(ledgerPath); proof = readJson(proofPath); } catch (err) {
    return { status: 'not_checked', reason: `unreadable source: ${err.code || err.message}` };
  }
  let expected;
  try { expected = tallyLedger(ledger); } catch (err) {
    return { status: 'not_checked', reason: err.message };
  }
  if (JSON.stringify(ledger.counts) !== JSON.stringify(expected)) {
    return { status: 'drift', reason: 'rule-standing.json counts disagree with its own rules', expected, actual: ledger.counts };
  }
  if (JSON.stringify(proof.ledgerCounts) !== JSON.stringify(expected)) {
    return { status: 'drift', reason: 'precision-proof.json ledgerCounts disagree with rule-standing.json', expected, actual: proof.ledgerCounts };
  }
  return { status: 'ok', expected, actual: proof.ledgerCounts };
}

function syncProofLedger(options = {}) {
  const proofPath = options.proofPath || PROOF_PATH;
  const ledger = readJson(options.ledgerPath || LEDGER_PATH);
  const proofText = fs.readFileSync(proofPath, 'utf8');
  const proof = JSON.parse(proofText);
  proof.ledgerCounts = tallyLedger(ledger);
  const eol = proofText.includes('\r\n') ? '\r\n' : '\n';
  const out = JSON.stringify(proof, null, 2).replace(/\n/g, eol) + (proofText.endsWith('\n') ? eol : '');
  fs.writeFileSync(proofPath, out);
  return proof.ledgerCounts;
}

if (require.main === module) {
  if (process.argv.includes('--check')) {
    const res = checkProofLedger();
    process.stdout.write(`precision-proof ledger: ${res.status}${res.reason ? ` (${res.reason})` : ''}\n`);
    process.exit(res.status === 'ok' ? 0 : res.status === 'drift' ? 1 : 3);
  }
  process.stdout.write(`ledgerCounts = ${JSON.stringify(syncProofLedger())}\n`);
}

module.exports = { tallyLedger, checkProofLedger, syncProofLedger, LEDGER_PATH, PROOF_PATH };
