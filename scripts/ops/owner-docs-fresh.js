#!/usr/bin/env node
'use strict';

/**
 * Owner docs fresh — were the two owner-facing state files checked today?
 *
 *   node scripts/ops/owner-docs-fresh.js                 # exit 0 fresh, 1 stale, 2 not checked
 *   node scripts/ops/owner-docs-fresh.js --today 2026-10-21
 *
 * Why this exists (Craig, 2026-10-21: "we can never rely on docs if you dont
 * update them every session"): a session read docs/ops/blocking-on-craig.json
 * nine days after its last edit and reported a destroyed box, a finished
 * release and a recovered deploy as open work. Every session reads these
 * files; none was required to write them back, and the Stop hook skipped any
 * session that changed no code. The date in each file means "checked", not
 * "edited": a session that re-measured and found nothing new still sets it.
 *
 * Checked: docs/handoff/LEDGER.json `asOf` and docs/ops/blocking-on-craig.json
 * `updated`, each against today's UTC date. Node 22 builtins only.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DOCS = [
  { rel: 'docs/handoff/LEDGER.json', field: 'asOf' },
  { rel: 'docs/ops/blocking-on-craig.json', field: 'updated' },
];

/**
 * @param {{rel: string, field: string, data: object|null, error?: string}[]} docs
 * @param {string} today ISO date (YYYY-MM-DD)
 * @returns {{stale: string[], notChecked: string[]}}
 */
function staleness(docs, today) {
  const stale = [];
  const notChecked = [];
  for (const doc of docs) {
    if (!doc.data) {
      notChecked.push(`${doc.rel}: ${doc.error || 'unreadable'}`);
      continue;
    }
    const value = doc.data[doc.field];
    const day = typeof value === 'string' ? value.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      notChecked.push(`${doc.rel}: "${doc.field}" is not a date (${JSON.stringify(value)})`);
    } else if (day !== today) {
      stale.push(`${doc.rel}: "${doc.field}" is ${day}, today is ${today}`);
    }
  }
  return { stale, notChecked };
}

function readDocs(root = ROOT) {
  return DOCS.map((doc) => {
    try {
      return { ...doc, data: JSON.parse(fs.readFileSync(path.join(root, doc.rel), 'utf8')) };
    } catch (err) {
      return { ...doc, data: null, error: err.code || err.message };
    }
  });
}

function main(argv) {
  const at = argv.indexOf('--today');
  const today = at >= 0 ? argv[at + 1] : new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today || '')) {
    process.stderr.write(`not checked: --today needs YYYY-MM-DD, got ${JSON.stringify(today)}\n`);
    return 2;
  }
  const { stale, notChecked } = staleness(readDocs(), today);
  for (const line of notChecked) process.stdout.write(`not checked: ${line}\n`);
  for (const line of stale) process.stdout.write(`stale: ${line}\n`);
  if (notChecked.length) return 2;
  return stale.length ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { DOCS, staleness, readDocs, main };
