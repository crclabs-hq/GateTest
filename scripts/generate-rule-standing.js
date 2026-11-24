#!/usr/bin/env node
/**
 * generate-rule-standing.js — computes each rule's standing (ADR-021 Stage 0)
 * and writes website/app/data/rule-standing.json, the one ledger the runner,
 * the report provenance and `gatetest --standing` read.
 *
 * Inputs, all already in the repo and none re-measured here:
 *   reliability-corpus/verdicts.json        judged real / false-positive findings
 *   reliability-corpus/*-planted.json       planted vulnerabilities (expect: blocks),
 *                                           credited only when ONE rule is listed:
 *                                           with several, the files do not record which fired
 *   website/app/data/precision.json         the published per-rule table (rules seen on the corpus)
 *   tests/**  `// control-pair: <rule>`     src/core/control-pairs.js
 *   data/rule-demotions.json                field-measured demotions
 *   reliability-corpus/verdicts/*.json      human-judged findings on code we did not write
 *                                           (real / acceptable / false-positive, with source
 *                                           repo, sha, judge and date); `apply` names the rules
 *                                           whose standing the evidence may move
 * The output is deterministic (no timestamp), so a test can regenerate it and
 * compare: tests/rule-standing.test.js.
 *
 * Usage:
 *   node scripts/generate-rule-standing.js            # write the ledger
 *   node scripts/generate-rule-standing.js --check    # exit 1 when the committed ledger is stale
 *   node scripts/generate-rule-standing.js --dry-run  # print, don't write
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { buildLedger, DEFAULT_LEDGER_PATH } = require(path.join(ROOT, 'src', 'core', 'rule-standing'));
const { controlPairCounts } = require(path.join(ROOT, 'src', 'core', 'control-pairs'));
const { loadDemotions } = require(path.join(ROOT, 'src', 'core', 'rule-demotion'));

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

/** Planted vulnerabilities that blocked by exactly one rule: unambiguous true positives. */
function loadPlantedHits(corpusDir, manifest) {
  const hits = [];
  for (const repo of manifest.repos || []) {
    if (!repo.planted) continue;
    const data = readJson(path.join(corpusDir, repo.planted));
    for (const v of data.vulns || []) {
      if (v.expect === 'blocks' && Array.isArray(v.rules) && v.rules.length === 1) {
        hits.push({ rule: v.rules[0].rule, module: v.rules[0].module });
      }
    }
  }
  return hits;
}

/** The judged-source documents under reliability-corpus/verdicts/, in name order. */
function loadJudgedSources(corpusDir) {
  const dir = path.join(corpusDir, 'verdicts');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => readJson(path.join(dir, f)));
}

/**
 * Gather the inputs from the repo at `root` and build the ledger.
 * @param {string} [root]
 * @param {{judgedSources?: object[]}} [opts] replaces the committed judged sources (tests)
 */
function generate(root = ROOT, opts = {}) {
  const corpusDir = path.join(root, 'reliability-corpus');
  const precision = readJson(path.join(root, 'website', 'app', 'data', 'precision.json'));
  const demotionsPath = path.join(root, 'data', 'rule-demotions.json');
  return buildLedger({
    verdicts: readJson(path.join(corpusDir, 'verdicts.json')).verdicts || [],
    judgedSources: opts.judgedSources || loadJudgedSources(corpusDir),
    plantedHits: loadPlantedHits(corpusDir, readJson(path.join(corpusDir, 'real-world.json'))),
    precisionRules: precision.rules || [],
    controlPairs: controlPairCounts(path.join(root, 'tests')),
    demotions: loadDemotions(demotionsPath).demotions,
    engineVersion: precision.engineVersion || null,
    sourceGeneratedAt: precision.generatedAt || null,
  });
}

// One line per rule: the ledger is generated data and a PR that regenerates it
// should not read as a thousand-line change.
const render = (ledger) => {
  const { rules, ...head } = ledger;
  const body = JSON.stringify(head, null, 2).replace(/\n}$/, `,\n  "rules": [\n${rules.map((r) => `    ${JSON.stringify(r)}`).join(',\n')}\n  ]\n}`);
  return `${body}\n`;
};

function main(argv) {
  const ledger = generate();
  const text = render(ledger);
  const c = ledger.counts;
  const summary = `rule standing: ${c.proven} proven, ${c.warning} warning, ${c.unproven} unproven of ${c.total} rules`;
  if (argv.includes('--dry-run')) { process.stdout.write(text); return 0; }
  if (argv.includes('--check')) {
    let current = null;
    try { current = fs.readFileSync(DEFAULT_LEDGER_PATH, 'utf8'); } catch { current = null; } // error-ok — a missing ledger is stale
    if (current === text) { console.log(`${summary} (ledger is current)`); return 0; }
    console.error(`${path.relative(ROOT, DEFAULT_LEDGER_PATH)} is stale: run node scripts/generate-rule-standing.js`);
    return 1;
  }
  fs.writeFileSync(DEFAULT_LEDGER_PATH, text);
  console.log(`${summary} -> ${path.relative(ROOT, DEFAULT_LEDGER_PATH)}`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { generate, render, loadPlantedHits, loadJudgedSources };
