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
 *   node scripts/generate-rule-standing.js --ratchet [--ratchet-base FILE] [--pr-summary]
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { buildLedger, DEFAULT_LEDGER_PATH, loadDemotions } = require(path.join(ROOT, 'src', 'core', 'rule-standing'));
const { controlPairCounts } = require(path.join(ROOT, 'src', 'core', 'control-pairs'));
const {
  diffStandingLedgers,
  evaluateStandingRatchet,
  buildStandingChangePrSummary,
} = require(path.join(ROOT, 'src', 'core', 'standing-ratchet-guard'));

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const readJsonOptional = (p) => {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } // error-ok — missing or corrupt base ledger reads as NOT CHECKED
};

const normalizeRelPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const plantedVerdictKey = (repo, file, line, rule) => `${repo || ''}|${normalizeRelPath(file)}|${line ?? ''}|${rule || ''}`;

/** Planted vulnerabilities that blocked by exactly one rule: unambiguous true positives.
 * Deduplicates against `verdicts` by `(repo, file, line, rule)` so findings already
 * judged in `reliability-corpus/verdicts.json` are never double-counted (Doctrine 16).
 */
function loadPlantedHits(corpusDir, manifest, verdicts = []) {
  const judgedKeys = new Set(
    (Array.isArray(verdicts) ? verdicts : []).map((v) => plantedVerdictKey(v.repo, v.file, v.line, v.rule)),
  );
  const hits = [];
  for (const repo of manifest.repos || []) {
    if (!repo.planted) continue;
    const data = readJson(path.join(corpusDir, repo.planted));
    const repoName = data.repo || repo.name;
    for (const v of data.vulns || []) {
      if (v.expect === 'blocks' && Array.isArray(v.rules) && v.rules.length === 1) {
        const rule = v.rules[0].rule;
        if (judgedKeys.has(plantedVerdictKey(repoName, v.file, v.line, rule))) continue;
        hits.push({ rule, module: v.rules[0].module });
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
  const verdicts = readJson(path.join(corpusDir, 'verdicts.json')).verdicts || [];
  return buildLedger({
    verdicts,
    judgedSources: opts.judgedSources || loadJudgedSources(corpusDir),
    plantedHits: loadPlantedHits(corpusDir, readJson(path.join(corpusDir, 'real-world.json')), verdicts),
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

/** Evaluate a standing ledger transition through the ADR-015 ratchet guard and render its PR summary. */
function evaluateLedgerTransition(beforeLedger, afterLedger, options = {}) {
  const diff = diffStandingLedgers(beforeLedger, afterLedger);
  const ratchet = evaluateStandingRatchet(beforeLedger, afterLedger, options);
  const prSummary = buildStandingChangePrSummary(ratchet);
  return { diff, ratchet, prSummary };
}

function parseCliArgs(argv) {
  const o = { dryRun: false, check: false, ratchet: false, prSummary: false, ratchetBase: null, prSummaryOut: null, ledgerPath: DEFAULT_LEDGER_PATH };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--check') o.check = true;
    else if (a === '--ratchet') o.ratchet = true;
    else if (a === '--pr-summary') o.prSummary = true;
    else if (a === '--ratchet-base') { o.ratchet = true; o.ratchetBase = path.resolve(argv[++i]); }
    else if (a === '--pr-summary-out') { o.ratchet = true; o.prSummaryOut = path.resolve(argv[++i]); }
    else if (a === '--ledger-path') o.ledgerPath = path.resolve(argv[++i]);
  }
  return o;
}

function runRatchetGate(opts, ledger, ledgerPath) {
  const beforeLedger = readJsonOptional(opts.ratchetBase || ledgerPath);
  const transition = evaluateLedgerTransition(beforeLedger, ledger);
  if (opts.prSummaryOut) {
    fs.mkdirSync(path.dirname(opts.prSummaryOut), { recursive: true });
    fs.writeFileSync(opts.prSummaryOut, transition.prSummary);
  }
  if (opts.prSummary) process.stdout.write(transition.prSummary);
  if (transition.ratchet.status !== 'PASSED') {
    console.error(`standing ratchet ${transition.ratchet.status}: ${transition.ratchet.summary}`);
    for (const v of transition.ratchet.violations) console.error(`  - ${v.code}: ${v.message}`);
    return false;
  }
  return true;
}

function main(argv) {
  const opts = parseCliArgs(argv);
  const ledger = generate();
  const text = render(ledger);
  const c = ledger.counts;
  const summary = `rule standing: ${c.proven} proven, ${c.warning} warning, ${c.unproven} unproven of ${c.total} rules`;
  if (opts.dryRun) {
    if ((opts.ratchet || opts.prSummary) && !runRatchetGate(opts, ledger, opts.ledgerPath)) return 1;
    process.stdout.write(text);
    return 0;
  }
  if (opts.check) {
    let current = null;
    try { current = fs.readFileSync(opts.ledgerPath, 'utf8'); } catch { current = null; } // error-ok — a missing ledger is stale
    if (opts.ratchet || opts.prSummary) {
      if (!runRatchetGate(opts, ledger, opts.ledgerPath)) return 1;
    }
    if (current === text) {
      const parsed = readJsonOptional(opts.ledgerPath);
      const selfCheck = evaluateStandingRatchet(parsed, ledger);
      if (selfCheck.status !== 'PASSED') {
        console.error(`standing ratchet ${selfCheck.status}: ${selfCheck.summary}`);
        return 1;
      }
      console.log(`${summary} (ledger is current)`);
      return 0;
    }
    console.error(`${path.relative(ROOT, opts.ledgerPath)} is stale: run node scripts/generate-rule-standing.js`);
    return 1;
  }
  if ((opts.ratchet || opts.prSummary) && !runRatchetGate(opts, ledger, opts.ledgerPath)) return 1;
  fs.writeFileSync(opts.ledgerPath, text);
  console.log(`${summary} -> ${path.relative(ROOT, opts.ledgerPath)}`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { generate, render, loadPlantedHits, loadJudgedSources, evaluateLedgerTransition, main };
