#!/usr/bin/env node
'use strict';
/**
 * Secrets Answer-Key Benchmark CLI (GT-F.317).
 * Usage: node scripts/secrets-benchmark.js [--json] [--fixture-dir <dir>]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const SecretsModule = require('../src/modules/secrets');
const {
  buildSyntheticCorpus, redactFindings, scoreSecretsBenchmark,
  assertNoSecretLeakage, inspectExternalSuites,
} = require('../src/core/secrets-answer-key');

function parseArgs(argv) {
  const opts = { json: false, fixtureDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--fixture-dir' && argv[i + 1]) opts.fixtureDir = argv[++i];
    else if (a.startsWith('--fixture-dir=')) opts.fixtureDir = a.slice('--fixture-dir='.length);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

async function scanDirectory(rootDir) {
  const checks = [];
  const result = { addCheck(id, passed, meta) { checks.push({ id, passed, ...(meta || {}) }); }, addInfo() {} };
  await new SecretsModule().run(result, { projectRoot: rootDir, suite: 'quick' });
  return redactFindings(checks);
}

async function runSecretsBenchmark(opts = {}) {
  const corpus = buildSyntheticCorpus();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-secrets-bench-'));
  let syntheticFindings;
  try {
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'node_modules/\n.env\n*.pem\n*.key\n');
    for (const [rel, body] of Object.entries(corpus.files)) {
      const full = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
    }
    syntheticFindings = await scanDirectory(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const syntheticControls = scoreSecretsBenchmark(corpus.cases, syntheticFindings);
  const externalSuites = [];
  for (const spec of inspectExternalSuites(opts.fixtureDir || null)) {
    if (spec.status !== 'AVAILABLE') { externalSuites.push(spec); continue; }
    const scored = scoreSecretsBenchmark(spec.cases, await scanDirectory(spec.dir));
    externalSuites.push({ name: spec.name, label: spec.label, status: 'SCORED', items: spec.items, ...scored });
  }

  const report = {
    milestone: 'GT-F.317', module: 'secrets', secretValuesStored: false,
    syntheticControls, externalSuites,
  };
  report.leakageCheck = assertNoSecretLeakage(report, corpus.secretTokens);
  return { report, secretTokens: corpus.secretTokens };
}

const fmtNum = (v) => (v === null || v === undefined ? 'n/a' : v.toFixed(4));
const fmtRow = (label, r) => `${label.padEnd(22)} ${String(r.tp).padStart(2)}  ${String(r.fp).padStart(2)}  `
  + `${String(r.fn).padStart(2)}  ${String(r.tn).padStart(2)}  `
  + `${fmtNum(r.precision).padEnd(7)} ${fmtNum(r.recall).padEnd(7)} `
  + `${fmtNum(r.precisionLowerBound).padEnd(7)} ${fmtNum(r.recallLowerBound)}`;

function formatTable(report) {
  const lines = [
    'GateTest Secrets Answer-Key Benchmark (GT-F.317)',
    'shape                  TP  FP  FN  TN  prec    rec     precLB  recLB',
    '----------------------------------------------------------------------',
    ...report.syntheticControls.shapes.map((r) => fmtRow(r.shape, r)),
    '----------------------------------------------------------------------',
    fmtRow('TOTAL', report.syntheticControls.totals),
    `Zero-secret-storage check: PASS (${report.leakageCheck.checkedTokens} tokens verified absent)`,
    'External suites:',
    ...report.externalSuites.map((s) => (s.status === 'SCORED'
      ? `  - ${s.name}: SCORED (${s.items} items, TP=${s.totals.tp} FP=${s.totals.fp} FN=${s.totals.fn} TN=${s.totals.tn})`
      : `  - ${s.name}: ${s.status} — ${s.reason}`)),
  ];
  return `${lines.join('\n')}\n`;
}

if (require.main === module) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`secrets-benchmark: ${err.message}\n`);
    process.exit(2);
  }
  runSecretsBenchmark(opts).then(({ report }) => {
    process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatTable(report));
  }).catch((err) => {
    process.stderr.write(`secrets-benchmark: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

module.exports = { runSecretsBenchmark, formatTable };
