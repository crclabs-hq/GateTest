/**
 * Adversarial mutator trainer (Wave 3) — self-tests the gate by mutating sampled
 * source files via src/core/mutation-engine.js and checking whether the gate emits
 * a new semantic error on the mutated line vs baseline. Uses an atomic sha256
 * sidecar (.gatetest/adversarial-mutator-restore.json) so SIGTERM/SIGINT/SIGKILL
 * leave the checkout recoverable, and reports aborted/budget-capped runs as NOT CHECKED.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const MutationEngine = require('../../../../src/core/mutation-engine.js');
const { notCheckedLines, createWarnOnce } = require('./not-checked.js');
const { writeLatestTrainerJson, mdCell, mdTable } = require('./trainer-io.js');
const {
  DEFAULT_TIMEOUT_PER_RUN_MS, gateArgs, runGate, parseJsonSafe, sidecarPath, writeSidecar, clearSidecar,
  restoreFromSidecar, SIDECAR_SKIPPED, LINT_STYLE_MODULES, lintDidNotRun, errorCountByRule, classifyMutant, mutationWasCaught, parseCheck,
} = require('./mutator-gate.js');

const DEFAULT_MAX_FILES = 6;
const DEFAULT_MAX_MUTATIONS_PER_FILE = 3;
const DEFAULT_SUITE = 'quick';
const DEFAULT_BUDGET_MS = 25 * 60_000;
const EXCLUDE_PATH_RE = /(?:^|\/)(?:node_modules|\.next|\.git|coverage|dist|build|tests?|__tests__|spec|specs|auto-generated)\/|\.(?:test|spec|min|bundle)\.[a-z]+$/i;

const warnOnce = createWarnOnce('adversarial-mutator');

function listSourceFiles(repoRoot, opts = {}) {
  const max = opts.maxFiles || DEFAULT_MAX_FILES;
  const out = [];
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* error-ok — skip unreadable dir */ return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
      if (EXCLUDE_PATH_RE.test('/' + rel)) continue;
      if (e.isDirectory()) { walk(full); continue; }
      if (e.isFile() && /\.(?:js|mjs|cjs|ts|mts|cts)$/.test(e.name)) out.push(rel);
    }
  }
  for (const d of ['src', 'website/app/lib']) {
    const abs = path.join(repoRoot, d);
    if (fs.existsSync(abs)) walk(abs);
  }
  if (out.length <= max) return out;
  const step = Math.max(1, Math.floor(out.length / max));
  const sampled = [];
  for (let i = 0; i < out.length && sampled.length < max; i += step) sampled.push(out[i]);
  return sampled;
}

async function run(opts = {}) {
  const repoRoot = opts.repoRoot || process.cwd();
  const maxFiles = opts.maxFiles || DEFAULT_MAX_FILES;
  const maxMutationsPerFile = opts.maxMutationsPerFile || DEFAULT_MAX_MUTATIONS_PER_FILE;
  const suite = opts.suite || DEFAULT_SUITE;
  const dryRun = !!opts.dryRun;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_PER_RUN_MS;
  const budgetMs = opts.budgetMs || DEFAULT_BUDGET_MS;
  const startedAt = Date.now();
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

  const result = {
    generatedAt: new Date().toISOString(), repoRoot, suite, files: 0, notChecked: [], terminated: null,
    recoveredFromSidecar: [], gateRuns: 0, mutationsTried: 0, mutationsCaught: 0, caughtByLint: 0,
    invalidMutants: 0, invalidReasons: [], mutationsErrored: 0, caught: [], lintCaught: [], coverageHoles: [], errors: [],
  };

  const recovered = restoreFromSidecar(repoRoot);
  result.recoveredFromSidecar = recovered.restored;
  for (const e of recovered.errors) result.errors.push(e);
  if (recovered.errors.length > 0) {
    const reason = recovered.skipped.length > 0
      ? `${recovered.skipped.join(', ')}: ${SIDECAR_SKIPPED}; the sidecar ${sidecarPath(repoRoot)} is kept for a human, and nothing was mutated`
      : `a previous run's sidecar could not be restored (${recovered.errors[0]}), so nothing was mutated`;
    result.notChecked.push({ input: 'sidecar', reason });
    return result;
  }

  const files = listSourceFiles(repoRoot, { maxFiles });
  result.files = files.length;
  if (files.length === 0) {
    result.notChecked.push({ input: 'source-files', reason: `no source files found under src/ or website/app/lib/ in ${repoRoot}` });
    return result;
  }

  let current = null;
  const onSignal = (sig) => {
    if (!result.terminated) result.terminated = sig;
    if (current) { try { current.kill('SIGTERM'); } catch { /* error-ok — already gone */ } }
  };
  const gateOpts = { gateBin: opts.gateBin, env: opts.env, onChild: (c) => { current = c; } };
  if (!dryRun) {
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }

  const filesNotReached = [];
  let mutantsNotReached = 0;
  try {
    for (const rel of files) {
      if (!dryRun && (result.terminated || Date.now() - startedAt > budgetMs)) { filesNotReached.push(rel); continue; }
      const abs = path.join(repoRoot, rel);
      let source;
      try { source = fs.readFileSync(abs, 'utf8'); } catch (err) { result.errors.push(`${rel}: read failed: ${err.message}`); continue; }
      let candidates;
      try { candidates = MutationEngine.generateMutations(source).slice(0, maxMutationsPerFile); } catch (err) {
        result.errors.push(`${rel}: generateMutations crashed: ${err.message}`);
        continue;
      }
      if (candidates.length === 0) continue;
      if (dryRun) { result.mutationsTried += candidates.length; continue; }

      result.gateRuns++;
      onProgress(`[adversarial-mutator] gate run ${result.gateRuns}: baseline ${rel} (${Math.round((Date.now() - startedAt) / 1000)}s elapsed)`);
      let base = await runGate(repoRoot, suite, timeoutMs, { ...gateOpts, file: rel });
      if (result.terminated) { filesNotReached.push(rel); continue; }
      if (base.report && lintDidNotRun(base.report)) base = { report: null, why: `the gate's lint step did not run (${lintDidNotRun(base.report)})` };
      if (!base.report) {
        result.errors.push(`${rel}: baseline gate run failed: ${base.why}`);
        result.notChecked.push({ input: 'gate-baseline', reason: `${rel}: ${base.why}, so none of its mutations were tried` });
        continue;
      }

      const originalParses = parseCheck(source, rel).state === 'ok';
      let reached = 0;
      for (const candidate of candidates) {
        if (result.terminated || Date.now() - startedAt > budgetMs) break;
        reached++;
        const mutated = MutationEngine.applyCandidate(source, candidate);
        if (mutated === source) continue;
        result.mutationsTried++;
        const at = `${rel}:${candidate.lineNumber}`;
        const operator = (candidate.mutation && candidate.mutation.name) || '?';

        if (originalParses) {
          const parsed = parseCheck(mutated, rel);
          if (parsed.state === 'invalid') {
            result.invalidMutants++;
            result.invalidReasons.push(`${at} (${operator}): the mutant does not parse - ${parsed.why}`);
            continue;
          }
        }

        let mut;
        try {
          writeSidecar(repoRoot, rel, source, mutated);
          fs.writeFileSync(abs, mutated, 'utf8');
          result.gateRuns++;
          onProgress(`[adversarial-mutator] gate run ${result.gateRuns}: mutant ${at} (${operator}, ${Math.round((Date.now() - startedAt) / 1000)}s elapsed)`);
          mut = await runGate(repoRoot, suite, timeoutMs, { ...gateOpts, file: rel });
        } catch (err) {
          mut = { report: null, why: `write failed: ${err.message}` };
        } finally {
          try {
            fs.writeFileSync(abs, source, 'utf8');
            clearSidecar(repoRoot);
          } catch (restoreErr) {
            result.errors.push(`${at}: could not restore the original after mutation — ${restoreErr.message}; the original is in ${sidecarPath(repoRoot)}`);
          }
        }
        if (result.terminated) { result.mutationsTried--; reached--; break; }
        if (mut.report && lintDidNotRun(mut.report)) mut = { report: null, why: `the gate's lint step did not run (${lintDidNotRun(mut.report)})` };
        if (!mut.report) {
          result.mutationsErrored++;
          result.errors.push(`${at}: gate run on the mutant failed: ${mut.why}`);
          continue;
        }
        const entry = {
          file: rel, line: candidate.lineNumber, operator,
          before: typeof candidate.original === 'string' ? candidate.original.trim() : null,
          after: typeof candidate.mutated === 'string' ? candidate.mutated.trim() : null,
        };
        const { verdict, newErrors, newSignals } = classifyMutant(base.report, mut.report, candidate.lineNumber);
        if (verdict === 'caught') {
          result.mutationsCaught++;
          result.caught.push({ ...entry, newErrors });
        } else if (verdict === 'caught-by-lint') {
          result.caughtByLint++;
          result.lintCaught.push({ ...entry, newErrors });
        } else if (verdict === 'invalid') {
          result.invalidMutants++;
        } else {
          result.coverageHoles.push({
            ...entry, newErrors, newSignals,
            note: 'Mutation slipped through — the gate emitted no new behaviour error on the mutated line vs its baseline',
          });
        }
      }
      mutantsNotReached += candidates.length - reached;
    }
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }

  if (result.terminated) {
    result.notChecked.push({
      input: 'terminated',
      reason: `the run received ${result.terminated} and stopped; the file being mutated was restored, and ${mutantsNotReached} mutant(s) plus ${filesNotReached.length} file(s) were not tried`,
    });
  } else if (filesNotReached.length > 0 || mutantsNotReached > 0) {
    const parts = [
      ...(mutantsNotReached > 0 ? [`${mutantsNotReached} mutant(s) of files already started`] : []),
      ...(filesNotReached.length > 0 ? [`${filesNotReached.length} of ${files.length} sampled file(s): ${filesNotReached.join(', ')}`] : []),
    ];
    result.notChecked.push({ input: 'budget', reason: `the wall budget (${Math.round(budgetMs / 1000)} s) ran out before ${parts.join(' and ')}` });
  }
  if (result.mutationsErrored > 0) {
    result.notChecked.push({ input: 'gate-runs', reason: `${result.mutationsErrored} mutant(s) got no gate verdict (errors below), so they are neither caught nor holes` });
  }
  if (result.mutationsTried === 0 && result.notChecked.length === 0) {
    result.notChecked.push({ input: 'mutations', reason: 'no mutation was tried (the sampled files produced no candidates)' });
  }
  return result;
}

function reportNotChecked(report) {
  const list = Array.isArray(report.notChecked) ? report.notChecked.slice() : [];
  if (list.length === 0 && !report.mutationsTried) {
    const why = (report.errors || [])[0];
    list.push({ input: 'mutations', reason: why ? `no mutation was tried: ${why}` : 'no mutation was tried' });
  }
  return list;
}

function renderMarkdown(report) {
  const nc = reportNotChecked(report);
  const lint = report.caughtByLint ? ` Caught by lint only (form, not behaviour): ${report.caughtByLint}.` : '';
  const invalid = report.invalidMutants ? ` Invalid (do not parse, not counted): ${report.invalidMutants}.` : '';
  const errored = report.mutationsErrored ? ` No verdict: ${report.mutationsErrored}.` : '';
  const lines = [
    '# Adversarial Mutator — Nightly Self-Test', '', `_Generated ${report.generatedAt}_`, '',
    `Suite: \`${report.suite}\`. Files sampled: ${report.files}. Mutations tried: ${report.mutationsTried}. Caught: **${report.mutationsCaught}**. Holes: **${report.coverageHoles.length}**.${lint}${invalid}${errored}`,
    '',
    ...((report.recoveredFromSidecar || []).length > 0
      ? [`Restored at start from a killed run's sidecar: ${report.recoveredFromSidecar.map((f) => `\`${f}\``).join(', ')}.`, ''] : []),
    ...notCheckedLines(nc),
  ];
  if (report.coverageHoles.length === 0) {
    if (nc.length === 0) lines.push('_No coverage holes detected. (Sample only — not exhaustive.)_');
  } else {
    lines.push('## Coverage holes', '', ...mdTable(
      ['File', 'Line', 'Operator', 'Before → After'],
      report.coverageHoles.slice(0, 50).map((h) => [`\`${h.file}\``, h.line, h.operator, `\`${mdCell((h.before || '').slice(0, 40))}\` → \`${mdCell((h.after || '').slice(0, 40))}\``]),
    ));
  }
  for (const [title, rows] of [['Caught', report.caught || []], ['Caught by lint only (form, not behaviour)', report.lintCaught || []]]) {
    if (rows.length === 0) continue;
    lines.push('', `## ${title}`, '', ...mdTable(
      ['File', 'Line', 'Operator', 'New error(s)'],
      rows.slice(0, 50).map((c) => [`\`${c.file}\``, c.line, c.operator, mdCell((c.newErrors || []).join(', '))]),
    ));
  }
  if (report.errors.length > 0) {
    lines.push('', '## Errors during run', '', ...report.errors.slice(0, 20).map((e) => `- ${e}`));
  }
  return lines.join('\n');
}

function defaultProgress(line) {
  process.stderr.write(`${line}\n`);
}

async function runCli(opts = {}) {
  const report = await run({ onProgress: defaultProgress, ...opts });
  console.log(renderMarkdown(report)); // code-quality-ok — CLI trainer prints markdown report to stdout
  const json = JSON.stringify(report, null, 2);
  if (opts.reportPath) {
    try { fs.writeFileSync(opts.reportPath, json); } catch { /* error-ok — stdout carries the report */ }
  } else {
    writeLatestTrainerJson('adversarial-mutator-latest.json', json);
    try {
      const holesDir = path.join(opts.repoRoot || process.cwd(), 'tests', 'auto-generated');
      fs.mkdirSync(holesDir, { recursive: true });
      fs.writeFileSync(path.join(holesDir, 'coverage-holes.json'), JSON.stringify({ generatedAt: report.generatedAt, coverageHoles: report.coverageHoles }, null, 2));
    } catch { /* error-ok — the holes file is a convenience copy for the nightly PR; the report is already returned */ }
  }
  if (report.terminated) process.exit(report.terminated === 'SIGINT' ? 130 : 143);
  return report;
}

function restoreOnlyCli(argv) {
  const i = argv.indexOf('--repo');
  const repoRoot = i >= 0 && argv[i + 1] ? path.resolve(argv[i + 1]) : process.cwd();
  const r = restoreFromSidecar(repoRoot);
  for (const f of r.restored) process.stdout.write(`restored ${f} from ${sidecarPath(repoRoot)}\n`);
  for (const f of r.cleared) process.stdout.write(`${f} already holds its original; removed the sidecar\n`);
  for (const e of r.errors) process.stderr.write(`NOT CHECKED: ${e}\n`);
  if (!r.restored.length && !r.cleared.length && !r.errors.length) process.stdout.write('no mutator sidecar: nothing to restore\n');
  return r.errors.length ? 1 : 0;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--restore-only')) process.exit(restoreOnlyCli(argv));
  runCli({}).catch((err) => { warnOnce(`fatal: ${err && err.message}`); process.exit(0); });
}

module.exports = {
  run, runCli, renderMarkdown, restoreFromSidecar, sidecarPath,
  _listSourceFiles: listSourceFiles, _errorCountByRule: errorCountByRule,
  _mutationWasCaught: mutationWasCaught, _classifyMutant: classifyMutant,
  _gateArgs: gateArgs, _parseJsonSafe: parseJsonSafe, _defaultProgress: defaultProgress,
  reportNotChecked, LINT_STYLE_MODULES,
};
