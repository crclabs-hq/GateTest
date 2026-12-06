#!/usr/bin/env node
'use strict';
/**
 * IaC & CI Answer-Key Benchmark CLI (GT-F.318).
 * Evaluates GateTest's real modules (terraform, kubernetes, dockerfile,
 * ciSecurity, bashSafety, shell) over labelled positive/negative pairs per
 * class, prints TP/FP/FN/TN, precision, recall, 95% lower bound, and explicit
 * NOT CHECKED counts for unclaimed classes and absent external suites.
 *
 *   node scripts/iac-ci-benchmark.js [--json] [--fixture-dir <dir>]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ModuleRegistry } = require('../src/core/registry');
const {
  BUILT_IN_KEY_PAIRS, loadExternalFixtures, scoreIacCiKey,
} = require('../src/core/iac-ci-answer-key');

function parseArgs(argv) {
  const opts = { json: false, fixtureDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--fixture-dir' && argv[i + 1]) opts.fixtureDir = argv[++i];
    else if (arg.startsWith('--fixture-dir=')) opts.fixtureDir = arg.slice(14);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

async function runRealModulesOnItem(item, moduleNames, registry) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-iac-ci-'));
  try {
    const dest = path.resolve(tmp, item.file);
    if (!dest.startsWith(tmp + path.sep)) return { error: `unsafe fixture path: ${item.file}` };
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, item.content, 'utf8');
    const findings = [];
    for (const modName of moduleNames) {
      const mod = registry.get(modName);
      if (!mod) return { error: `module "${modName}" failed to load` };
      const checks = [];
      const result = { checks, addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } };
      await mod.run(result, { projectRoot: tmp });
      for (const c of checks) {
        if (!c.passed) findings.push({ module: modName, name: c.name, severity: c.severity || 'error', file: c.file || item.file });
      }
    }
    return { findings, unparsedFiles: 0 };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function runBenchmark(opts = {}) {
  const registry = new ModuleRegistry().loadBuiltIn();
  const runFn = (item, mods) => runRealModulesOnItem(item, mods, registry);
  const builtIn = await scoreIacCiKey(BUILT_IN_KEY_PAIRS, runFn);
  const ext = loadExternalFixtures(opts.fixtureDir || null);
  let externalSuite;
  if (ext.status === 'LOADED') {
    const scored = await scoreIacCiKey(ext.items, runFn);
    externalSuite = { status: 'SCORED', dir: path.resolve(opts.fixtureDir), unreadable: ext.unreadable, ...scored };
  } else {
    externalSuite = { status: 'NOT CHECKED', dir: opts.fixtureDir || null, reason: ext.reason };
  }
  return { milestone: 'GT-F.318', ...builtIn, externalSuite };
}

const fmt = (v) => (v === null || v === undefined ? 'n/a' : Number(v).toFixed(4));

function formatTable(report) {
  const lines = [
    'GateTest IaC & CI Answer-Key Benchmark (GT-F.318)',
    'Class           | Modules                       | TP | FP | FN | TN | Prec   | Rec    | LB95   | Status',
    '----------------+-------------------------------+----+----+----+----+--------+--------+--------+------------',
  ];
  for (const [cls, r] of Object.entries(report.classes)) {
    lines.push([
      cls.padEnd(15), r.modules.join(',').padEnd(29),
      String(r.tp).padStart(2), String(r.fp).padStart(2), String(r.fn).padStart(2), String(r.tn).padStart(2),
      fmt(r.precision).padStart(6), fmt(r.recall).padStart(6), fmt(r.precisionLowerBound).padStart(6), r.status,
    ].join(' | '));
  }
  const t = report.totals;
  lines.push('----------------+-------------------------------+----+----+----+----+--------+--------+--------+------------');
  lines.push([
    'TOTAL'.padEnd(15), '6 real modules'.padEnd(29),
    String(t.tp).padStart(2), String(t.fp).padStart(2), String(t.fn).padStart(2), String(t.tn).padStart(2),
    fmt(t.precision).padStart(6), fmt(t.recall).padStart(6), fmt(t.precisionLowerBound).padStart(6), 'SCORED',
  ].join(' | '));
  lines.push('');
  lines.push(`NOT CHECKED classes (${report.notCheckedCount}):`);
  for (const nc of report.notCheckedClasses) {
    lines.push(`  - ${nc.class}: ${nc.status} (${nc.reason}; items=${nc.itemCount})`);
  }
  const ext = report.externalSuite;
  lines.push(`External fixture suite: ${ext.status}${ext.reason ? ` (${ext.reason})` : ` (${ext.dir})`}`);
  lines.push(`Note: ${report.evidenceNote}`);
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runBenchmark(opts);
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatTable(report)}\n`);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`iac-ci-benchmark error: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

module.exports = { parseArgs, runRealModulesOnItem, runBenchmark, formatTable };
