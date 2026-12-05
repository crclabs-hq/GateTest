#!/usr/bin/env node
'use strict';

/**
 * Go & Python Answer-Key Benchmark CLI (GT-F.319).
 *
 * Evaluates GateTest's real Go (`src/modules/go-lang.js`, `src/core/go-ast-prover.js`)
 * and Python (`src/modules/python.js`, `src/core/ast-python.js`) analyzers against
 * unsafe + safe-twin controls and inspects external benchmark datasets.
 *
 * Usage:
 *   node scripts/go-python-benchmark.js [--json] [--fixture-dir <dir>]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const GoModule = require('../src/modules/go-lang');
const PythonModule = require('../src/modules/python');
const { analyzeGoSource, analyzeGoDirectory } = require('../src/core/go-ast-prover');
const { analyzePythonSecurity } = require('../src/core/ast-python');
const { evaluateGoPythonBenchmark } = require('../src/core/go-python-answer-key');

function parseArgs(argv) {
  const opts = { json: false, fixtureDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--fixture-dir') { opts.fixtureDir = argv[++i] || null; }
    else if (a.startsWith('--fixture-dir=')) { opts.fixtureDir = a.slice('--fixture-dir='.length) || null; }
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function runModuleOnDir(mod, dir) {
  const checks = [];
  const collector = { addCheck(name, passed, detail = {}) { checks.push({ name, passed, ...detail }); } };
  mod.run(collector, { projectRoot: dir });
  return checks.filter((c) => !c.passed).map((c) => ({ rule: c.name, severity: c.severity || 'warning' }));
}

function evaluateWithRealModule(lang, sample) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `gt-f319-${lang}-`));
  try {
    fs.writeFileSync(path.join(tmp, sample.file), sample.code, 'utf8');
    const mod = lang === 'go' ? new GoModule() : new PythonModule();
    const modFindings = runModuleOnDir(mod, tmp);
    const astFindings = lang === 'go'
      ? analyzeGoSource(sample.code, sample.file).findings
      : analyzePythonSecurity(sample.code, sample.file).findings;
    return [...astFindings, ...modFindings];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function scanExternalSuite(entry, suite) {
  if (entry.language === 'go') {
    const ast = analyzeGoDirectory(entry.dir);
    const mod = runModuleOnDir(new GoModule(), entry.dir).filter((f) => f.severity === 'error');
    return { status: 'CHECKED', findings: ast.findings.length + mod.length, astFindings: ast.findings.length, moduleErrors: mod.length };
  }
  const pyMod = new PythonModule();
  const unsafeDir = suite.unsafeSubdir && fs.existsSync(path.join(entry.dir, suite.unsafeSubdir))
    ? path.join(entry.dir, suite.unsafeSubdir) : entry.dir;
  const unsafeFindings = runModuleOnDir(pyMod, unsafeDir).length;
  const safeTwinFindings = entry.safeTwinDir ? runModuleOnDir(pyMod, entry.safeTwinDir).length : null;
  return { status: 'CHECKED', findings: unsafeFindings, safeTwinFindings };
}

const pct = (v) => (v === null || v === undefined ? '  n/a' : `${(v * 100).toFixed(1)}%`.padStart(6));

function formatReport(report) {
  const lines = [];
  for (const lang of [report.go, report.python]) {
    lines.push(`\n== ${lang.language.toUpperCase()} Answer-Key Controls (TP=${lang.tp} FP=${lang.fp} FN=${lang.fn} TN=${lang.tn} prec=${pct(lang.precision)} rec=${pct(lang.recall)} 95%LB=${pct(lang.lowerBound)}) ==`);
    lines.push('class                   CWE      TP  FP  FN  TN   prec    rec  95%LB');
    for (const c of lang.classes) {
      lines.push(
        `${c.vulnClass.padEnd(23)} ${c.cwe.padEnd(8)} ${String(c.tp).padStart(2)}  ${String(c.fp).padStart(2)}  ${String(c.fn).padStart(2)}  ${String(c.tn).padStart(2)} ${pct(c.precision)} ${pct(c.recall)} ${pct(c.lowerBound)}`,
      );
    }
  }
  lines.push('\n== External Benchmark Datasets ==');
  for (const s of report.externalSuites) {
    if (s.status === 'NOT CHECKED') lines.push(`  ${s.id.padEnd(15)} [${s.language.padEnd(6)}] NOT CHECKED — ${s.reason}`);
    else lines.push(`  ${s.id.padEnd(15)} [${s.language.padEnd(6)}] ${s.status} (files=${s.files}, findings=${s.findings}${s.safeTwinFindings !== null && s.safeTwinFindings !== undefined ? `, safeTwin=${s.safeTwinFindings}` : ''})`);
  }
  const t = report.summary;
  lines.push(`\nTotal: TP=${t.tp} FP=${t.fp} FN=${t.fn} TN=${t.tn} precision=${pct(t.precision)} recall=${pct(t.recall)} 95%LB=${pct(t.lowerBound)}`);
  return `${lines.join('\n')}\n`;
}

function runBenchmarkCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const report = evaluateGoPythonBenchmark({
    fixtureDir: opts.fixtureDir,
    goEvaluator: (sample) => evaluateWithRealModule('go', sample),
    pythonEvaluator: (sample) => evaluateWithRealModule('python', sample),
    scanSuite: scanExternalSuite,
  });
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  return report;
}

if (require.main === module) {
  try {
    runBenchmarkCli();
  } catch (err) {
    process.stderr.write(`go-python-benchmark: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
}

module.exports = { parseArgs, evaluateWithRealModule, scanExternalSuite, formatReport, runBenchmarkCli };
