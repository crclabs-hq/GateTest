#!/usr/bin/env node
/**
 * Language recall + precision — planted bugs from public write-ups, measured.
 *
 * Runs the Go, Python, Java and Rust line rules over
 * reliability-corpus/language-recall/ and prints, per language, how many
 * planted bugs were caught and how many findings landed anywhere else (the
 * quiet idiom beside each bug, or an unmarked line). Holds the floors in
 * reliability-corpus/language-recall.json: minCaught only rises,
 * maxFalsePositives only falls.
 *
 * Usage:
 *   node scripts/language-recall.js                 # print, exit 1 below a floor
 *   node scripts/language-recall.js --json          # the measurement as JSON
 *   node scripts/language-recall.js --write-json website/app/data/language-recall.json
 *   node scripts/language-recall.js --ratchet       # raise floors / lower ceilings to this run
 *
 * The website file is what /precision renders (through
 * website/app/lib/language-recall.js); tests/language-recall.test.js fails
 * when it and a fresh measurement disagree, so a rule change regenerates it
 * in the same commit. Nothing on that table is typed by hand.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FLOORS = path.join(ROOT, 'reliability-corpus', 'language-recall.json');
const recall = require(path.join(ROOT, 'src', 'core', 'reliability', 'language-recall'));
const lib = require(path.join(ROOT, 'website', 'app', 'lib', 'language-recall'));

function parseArgs(argv) {
  const opts = { json: false, writeJson: null, ratchet: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') opts.json = true;
    else if (argv[i] === '--ratchet') opts.ratchet = true;
    else if (argv[i] === '--write-json') { opts.writeJson = argv[i + 1]; i += 1; }
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return opts;
}

/** The published document. generatedAt is the only field a re-run changes on the same tree. */
function buildDocument(languages, now = new Date()) {
  return {
    schemaVersion: lib.SCHEMA_VERSION,
    source: lib.SOURCE,
    corpus: 'reliability-corpus/language-recall',
    generatedAt: now.toISOString(),
    engineVersion: require(path.join(ROOT, 'package.json')).version,
    languages,
  };
}

function readFloors() {
  const doc = JSON.parse(fs.readFileSync(FLOORS, 'utf8'));
  return doc.languages || {};
}

function printTable(languages) {
  const out = [];
  out.push('language   caught    recall  false+  precision  quiet idioms quiet');
  for (const l of languages) {
    const precision = lib.percent(l.caught, l.caught + l.falsePositives) || 'n/a';
    out.push(`${l.displayName.padEnd(10)} ${`${l.caught}/${l.expected}`.padEnd(9)} ${String(lib.percent(l.caught, l.expected) || 'n/a').padEnd(7)} ${String(l.falsePositives).padEnd(7)} ${precision.padEnd(10)} ${l.quietCasesClean}/${l.quietCases}`);
    for (const r of l.caseRows) {
      if (r.missedRules.length > 0) out.push(`  missed  ${r.id} (${r.missedRules.join(', ')})${r.lineRuleLimit ? ' — beyond a line rule' : ''}`);
      for (const fp of r.falsePositives) out.push(`  false+  ${r.id}: ${fp}`);
    }
  }
  process.stdout.write(`${out.join('\n')}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const languages = recall.measureLanguageRecall();
  if (opts.json) process.stdout.write(`${JSON.stringify(buildDocument(languages), null, 2)}\n`);
  else printTable(languages);

  if (opts.writeJson) {
    const doc = buildDocument(languages);
    const errors = lib.validateLanguageRecall(doc);
    if (errors.length > 0) throw new Error(`refusing to write an invalid document: ${errors.join('; ')}`);
    fs.writeFileSync(path.resolve(ROOT, opts.writeJson), `${JSON.stringify(doc, null, 2)}\n`);
  }

  const floors = readFloors();
  if (opts.ratchet) {
    const raw = JSON.parse(fs.readFileSync(FLOORS, 'utf8'));
    raw.languages = recall.ratchetFloors(languages, floors);
    fs.writeFileSync(FLOORS, `${JSON.stringify(raw, null, 2)}\n`);
    return 0;
  }
  const problems = recall.checkFloors(languages, floors);
  for (const p of problems) process.stderr.write(`FAIL ${p}\n`);
  return problems.length > 0 ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`language-recall: ${err.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { buildDocument, parseArgs };
